import type { NextFunction, Request, Response } from "express";
import redis from "../redis/connect.redis";

const EPOCH_KEY = "sm-erp:read-cache:epoch:v1";
const ACTIVE_WRITES_KEY = "sm-erp:read-cache:writes:v1";
const CACHE_PREFIX = "sm-erp:read-cache:v1:";
const CACHE_TTL_SECONDS = 30;
let localActiveWrites = 0;

type RedisSnapshot = { epoch: string; activeWrites: number };

const readRedisSnapshot = async (): Promise<RedisSnapshot | null> => {
    if (redis.status !== "ready") return null;

    const values = await redis.mget(EPOCH_KEY, ACTIVE_WRITES_KEY);
    return {
        epoch: values[0] ?? "0",
        activeWrites: Number(values[1] ?? 0),
    };
};

/**
 * Cache-aside for expensive, read-only responses.
 * Cache entries are namespaced by a global write epoch. A cache hit is only
 * served when no write is in progress and the epoch is unchanged.
 */
export const getRedisCached = async <T>(
    key: string,
    loader: () => Promise<T>,
    ttlSeconds = CACHE_TTL_SECONDS,
): Promise<T> => {
    if (localActiveWrites > 0) return loader();

    let before: RedisSnapshot | null = null;
    let cacheKey = "";

    try {
        before = await readRedisSnapshot();
        if (!before || before.activeWrites > 0) return loader();

        cacheKey = `${CACHE_PREFIX}${before.epoch}:${key}`;
        const cached = await redis.get(cacheKey);

        const afterRead = await readRedisSnapshot();
        if (
            !afterRead ||
            afterRead.activeWrites > 0 ||
            afterRead.epoch !== before.epoch ||
            localActiveWrites > 0
        ) {
            return loader();
        }

        if (cached !== null) {
            try {
                return JSON.parse(cached) as T;
            } catch {
                // Corrupt cache entry: discard it and rebuild from PostgreSQL.
                await redis.del(cacheKey).catch(() => undefined);
            }
        }
    } catch {
        // Redis is an optimization only. PostgreSQL remains authoritative.
        return loader();
    }

    const fresh = await loader();

    try {
        const beforeWrite = await readRedisSnapshot();
        if (
            beforeWrite &&
            before &&
            beforeWrite.activeWrites === 0 &&
            beforeWrite.epoch === before.epoch &&
            localActiveWrites === 0
        ) {
            await redis.set(
                cacheKey,
                JSON.stringify(fresh),
                "EX",
                Math.max(1, ttlSeconds),
            );
        }
    } catch {
        // A cache write failure must never fail an otherwise successful API read.
    }

    return fresh;
};

const beginWrite = async (): Promise<boolean> => {
    localActiveWrites += 1;

    if (redis.status !== "ready") return false;

    try {
        await redis
            .multi()
            .incr(EPOCH_KEY)
            .incr(ACTIVE_WRITES_KEY)
            .expire(ACTIVE_WRITES_KEY, 3600)
            .exec();
        return true;
    } catch (error) {
        console.warn("Redis cache pre-invalidation failed:", error);
        return false;
    }
};

const finishWrite = async (redisTracked: boolean): Promise<void> => {
    localActiveWrites = Math.max(0, localActiveWrites - 1);

    if (!redisTracked || redis.status !== "ready") return;

    try {
        // Atomic completion prevents concurrent writes from clearing each
        // other's in-flight marker. The epoch changes after the DB response.
        await redis.eval(
            `local active = redis.call('DECR', KEYS[1])
             redis.call('INCR', KEYS[2])
             if active <= 0 then redis.call('DEL', KEYS[1]) end
             return active`,
            2,
            ACTIVE_WRITES_KEY,
            EPOCH_KEY,
        );
    } catch (error) {
        console.warn("Redis cache post-invalidation failed:", error);
    }
};

/**
 * Apply before API routers. Writes invalidate the shared cache namespace
 * before the handler runs and again when the response completes.
 */
export const redisReadCacheMiddleware = (
    req: Request,
    res: Response,
    next: NextFunction,
): void => {
    const isWrite = ["POST", "PUT", "PATCH", "DELETE"].includes(req.method);
    if (!isWrite || !req.path.startsWith("/api")) {
        next();
        return;
    }

    void beginWrite().then((redisTracked) => {
        let completed = false;
        const complete = (): void => {
            if (completed) return;
            completed = true;
            void finishWrite(redisTracked);
        };

        res.once("finish", complete);
        res.once("close", () => {
            // A client disconnect can close the socket before the DB write
            // finishes. Release this process-local guard, but leave the shared
            // Redis marker to expire rather than exposing possibly stale data.
            if (!res.writableFinished && !completed) {
                completed = true;
                localActiveWrites = Math.max(0, localActiveWrites - 1);
            }
        });
        next();
    }).catch((error) => {
        console.warn("Redis cache write guard failed:", error);
        next();
    });
};
