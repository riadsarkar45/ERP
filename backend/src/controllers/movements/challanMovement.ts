import { createHash } from "crypto";
import type { Request, Response } from "express";
import prisma from "../../database/prismaClient/prisma";
import { getRedisCached } from "../../utils/redisReadCache";

// ----- Limits -----
const MAX_PAGE_SIZE = 100;
const LEGACY_TAKE = 100;     // old behaviour, used only when the caller sends no ?limit
const OPTION_LIMIT = 50;     // max distinct values returned for a column filter dropdown
const MAX_FILTER_VALUES = 200;

// Columns the table can filter on the server
const FILTER_KEYS = ["challanNo", "jobNo", "composition", "color", "fromFactory", "toFactory"] as const;
type FilterKey = typeof FILTER_KEYS[number];

const OTHERS_TYPES: Record<string, string> = {
    "compacting": "Received From Compacting",
    "reprocess": "Received From Reprocess",
    "heat-set": "Received From HEAT Set",
    "trumble": "Received From Trumble",
};

const ORDER_DELIVERY_TYPES: Record<string, string[]> = {
    knittingOrder: ["Yarn Delivery", "Yarn Return", "Grey Received", "Grey Fabric Received", "Finish Received"],
    dyeingOrder: ["Grey Delivery", "Grey Return", "Grey Received", "Finish Received"],
    aopOrder: ["Sent For Aop", "Received From Aop", "AOP Finish Fabric Rcvd", "Return From Aop"],
    yarnDyeingOrder: [
        "Yarn Delivery For Yarn Dye",
        "Yarn Return From Yarn Dye",
        "Yarn Received From Yarn Dye",
        "Finish Received",
        "Finish Return",
    ],
};

// Delivery types that belong to each order type / "others" type
const getDeliveryTypes = (orderType: string, noOrderType?: string): string[] => {
    const other = noOrderType ? OTHERS_TYPES[noOrderType] : undefined;
    if (other) return [other];
    return ORDER_DELIVERY_TYPES[orderType] ?? [];
};

// ?filters={"jobNo":["A1"],"toFactory":["X"]}  ->  whitelisted, size-limited object
const parseFilters = (raw?: string): Partial<Record<FilterKey, string[]>> => {
    if (!raw) return {};
    try {
        const parsed = JSON.parse(raw);
        const out: Partial<Record<FilterKey, string[]>> = {};
        FILTER_KEYS.forEach((key) => {
            const value = parsed?.[key];
            if (Array.isArray(value) && value.length > 0) {
                out[key] = value
                    .map((v: unknown) => String(v).slice(0, 200))
                    .slice(0, MAX_FILTER_VALUES);
            }
        });
        return out;
    } catch {
        return {};
    }
};

// ?challanMonths=2026-09,2026-08  ->  [{ gte, lt }] date ranges (UTC)
const parseMonthRanges = (raw?: string) => {
    if (!raw) return [];
    return raw
        .split(",")
        .map((m) => m.trim())
        .filter((m) => /^\d{4}-(0[1-9]|1[0-2])$/.test(m))
        .slice(0, 60)
        .map((m) => {
            const [y, mo] = m.split("-").map(Number);
            return {
                gte: new Date(Date.UTC(y!, mo! - 1, 1)),
                lt: new Date(Date.UTC(y!, mo!, 1)),
            };
        });
};

// Short, fixed-length cache keys even with long filter lists
const makeKey = (prefix: string, parts: unknown) =>
    `${prefix}:${createHash("sha1").update(JSON.stringify(parts)).digest("hex")}`;

export const challanMovement = async (req: Request, res: Response) => {
    const { orderType, noOrderType, deliveryStatus } = req.params as { orderType: string, noOrderType: string, deliveryStatus: string };
    const { limit: limitRaw, cursor: cursorRaw, filters: filtersRaw, challanMonths } = req.query as {
        limit?: string;
        cursor?: string;
        filters?: string;
        challanMonths?: string;
    };

    if (!orderType) {
        return res.status(400).send({ msg: "No order type found", type: "error" });
    }

    const deliveryTypes = getDeliveryTypes(orderType, noOrderType);
    if (deliveryTypes.length === 0) {
        return res.status(400).send({ msg: "Invalid order type", type: "error" });
    }

    // Callers that do not send ?limit keep the old behaviour.
    const paged = limitRaw !== undefined;
    const limit = Math.min(Math.max(parseInt(limitRaw ?? "", 10) || 25, 1), MAX_PAGE_SIZE);

    // Numeric-looking cursors are converted to Number
    const cursorId = cursorRaw ? (/^\d+$/.test(cursorRaw) ? Number(cursorRaw) : cursorRaw) : null;

    // "Others" movements are not tied to a priced work order
    const isOthersType = noOrderType in OTHERS_TYPES;

    const filters = parseFilters(filtersRaw);
    const monthRanges = parseMonthRanges(challanMonths);

    const deliveryWhere: any = { deliveryType: { in: deliveryTypes } };
    if (deliveryStatus === "inTransit") deliveryWhere.deliveryStatus = "inTransit";
    if (filters.toFactory) deliveryWhere.toFactory = { in: filters.toFactory };
    if (filters.fromFactory) deliveryWhere.fromFactory = { in: filters.fromFactory };
    if (filters.challanNo) {
        const nums = filters.challanNo.map(Number).filter((n) => Number.isInteger(n));
        deliveryWhere.challanNo = { in: nums.length > 0 ? nums : [-1] };
    }
    if (monthRanges.length > 0) {
        deliveryWhere.OR = monthRanges.map((range) => ({ deliveryDate: range }));
    }

    const where: any = {
        orderType,
        deliveries: { some: deliveryWhere },
    };
    if (filters.jobNo) where.workOrder = { jobNo: { in: filters.jobNo } };
    if (filters.composition) where.composition = { in: filters.composition };
    if (filters.color) where.color = { in: filters.color };

    try {
        const scope = { orderType, noOrderType, deliveryStatus, filters, monthRanges };
        const ttl = deliveryStatus === "inTransit" ? 5 : 8;
        const take = paged ? limit + 1 : LEGACY_TAKE;

        const pagePromise = getRedisCached(
            makeKey("challan-movement", { ...scope, take, cursorId }),
            () => prisma.composition.findMany({
                // "id < cursor" still works if the cursor row has been deleted
                where: paged && cursorId !== null ? { ...where, id: { lt: cursorId } } : where,
                orderBy: { id: "desc" },
                take,
                select: {
                    composition: true,
                    ...(!isOthersType && { unitePrice: true }),
                    id: true,
                    workOrderQty: true,
                    color: true,
                    yarnCount: true,
                    lotNo: true,
                    piId: true,
                    yarnComposition: true,
                    yarnColors: { select: { color: true } },
                    workOrder: { select: { jobNo: true, factoryName: true } },
                    deliveries: {
                        where: deliveryWhere,
                        orderBy: { createdAt: "desc" },
                        select: {
                            deliveryQty: true, deliveryDate: true, deliveryType: true,
                            id: true, challanNo: true, toFactory: true, fromFactory: true,
                            deliveryStatus: true,
                        },
                    },
                },
            }),
            ttl,
        );

        // Total is only needed once, with the first page (used by the progress bar)
        const totalPromise = paged && cursorId === null
            ? getRedisCached(makeKey("challan-movement-count", scope), () => prisma.composition.count({ where }), ttl)
            : Promise.resolve(undefined);

        const [compositions, total] = await Promise.all([pagePromise, totalPromise]);

        const hasMore = paged && compositions.length > limit;
        const data = hasMore ? compositions.slice(0, limit) : compositions;
        const nextCursor = hasMore ? data[data.length - 1]!.id : null;

        return res.status(200).send({
            msg: "Deliveries found",
            type: "success",
            data,
            nextCursor,
            hasMore,
            total,
        });
    } catch (err) {
        console.error("challanMovement failed:", err);
        return res.status(500).send({ msg: "Internal server error", type: "error" });
    }
};

// GET /challan-filter-options/:orderType?field=toFactory&q=sal
export const challanFilterOptions = async (req: Request, res: Response) => {
    const { orderType } = req.params as { orderType: string };
    const { field, q, noOrderType } = req.query as { field?: string; q?: string; noOrderType?: string };

    if (!orderType || !field || !(FILTER_KEYS as readonly string[]).includes(field)) {
        return res.status(400).send({ msg: "Invalid filter field", type: "error" });
    }

    const key = field as FilterKey;
    const term = String(q ?? "").trim().slice(0, 100);
    const deliveryTypes = getDeliveryTypes(orderType, noOrderType);
    const hasDeliveries = { some: { deliveryType: { in: deliveryTypes } } };

    const loadValues = async (): Promise<string[]> => {
        let values: unknown[] = [];

        if (key === "jobNo") {
            const rows: any[] = await prisma.composition.findMany({
                where: {
                    orderType,
                    deliveries: hasDeliveries,
                    ...(term && { workOrder: { jobNo: { contains: term } } }),
                } as any,
                orderBy: { id: "desc" },
                take: 400,
                select: { workOrder: { select: { jobNo: true } } },
            });
            values = rows.map((r) => r.workOrder?.jobNo);
        } else if (key === "composition" || key === "color") {
            const rows: any[] = await prisma.composition.findMany({
                where: {
                    orderType,
                    deliveries: hasDeliveries,
                    ...(term && { [key]: { contains: term } }),
                } as any,
                distinct: [key] as any,
                orderBy: { [key]: "asc" } as any,
                take: OPTION_LIMIT,
                select: { [key]: true } as any,
            });
            values = rows.map((r) => r[key]);
        } else if (key === "challanNo") {
            // Int column: only a whole number can match
            const numeric = Number(term);
            if (term && !Number.isInteger(numeric)) return [];
            const rows: any[] = await prisma.deliveries.findMany({
                where: {
                    deliveryType: { in: deliveryTypes },
                    ...(term && { challanNo: numeric }),
                } as any,
                distinct: ["challanNo"] as any,
                orderBy: { challanNo: "desc" },
                take: OPTION_LIMIT,
                select: { challanNo: true },
            });
            values = rows.map((r) => r.challanNo);
        } else {
            // fromFactory / toFactory
            const rows: any[] = await prisma.deliveries.findMany({
                where: {
                    deliveryType: { in: deliveryTypes },
                    ...(term && { [key]: { contains: term } }),
                } as any,
                distinct: [key] as any,
                orderBy: { [key]: "asc" } as any,
                take: OPTION_LIMIT,
                select: { [key]: true } as any,
            });
            values = rows.map((r) => r[key]);
        }

        return [...new Set(values.filter((v) => v !== null && v !== undefined && v !== "").map(String))]
            .slice(0, OPTION_LIMIT);
    };

    try {
        const data = await getRedisCached(
            makeKey("challan-options", { orderType, noOrderType, key, term }),
            loadValues,
            30,
        );
        return res.status(200).send({ type: "success", data });
    } catch (err) {
        console.error("challanFilterOptions failed:", err);
        return res.status(500).send({ msg: "Internal server error", type: "error" });
    }
};

export const challanMovementByChallanNo = async (req: Request, res: Response) => {
    const { challanNo, orderType, jobNo } = req.params as { challanNo: string, jobNo: string, deliveryType: string, orderType: string };
    const challan = Number(challanNo);

    if (!challanNo || !orderType || !Number.isInteger(challan)) {
        return res.status(400).send({ msg: "Missing or invalid parameters", type: "error" });
    }

    try {
        const comps = await prisma.composition.findMany({
            where: {
                orderType,
                workOrder: { jobNo },
                // let the database skip compositions without this challan
                deliveries: { some: { challanNo: challan } },
            },
            select: {
                composition: true,
                lotNo: true,
                piId: true,
                yarnComposition: true,
                yarnCount: true,
                machineDia: true,
                unitePrice: true,
                deliveries: {
                    where: { challanNo: challan },
                    orderBy: { id: "desc" },
                    select: {
                        id: true,
                        deliveryQty: true,
                        deliveryType: true,
                        challanNo: true,
                        createdAt: true,
                        deliveryDate: true,
                        deliveryMonth: true,
                        toFactory: true,
                        fromFactory: true,
                    },
                },
            },
        });

        if (comps.length === 0) {
            return res.status(404).send({ msg: "No deliveries found for the given challan number", type: "error" });
        }

        return res.status(200).send({ data: comps });
    } catch (err) {
        console.error("challanMovementByChallanNo failed:", err);
        return res.status(500).send({ msg: "Internal server error", type: "error" });
    }
};

const MONTH_ORDER = [
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December",
];

export const deliveryMonth = async (_req: Request, res: Response) => {
    try {
        // groupBy runs in the database, so only one row per month comes back
        const rows = await getRedisCached("delivery-months", () => prisma.deliveries.groupBy({
            by: ["deliveryMonth"],
        }), 60);

        if (rows.length === 0) {
            return res.status(404).send({ message: "No months found", type: "error" });
        }

        const months = [
            ...new Set(
                rows
                    .map((r) => r.deliveryMonth)
                    .filter((m) => m && m !== "N/A")
                    .map((m) => m!.split(" ")[0]!),
            ),
        ].sort((a, b) => MONTH_ORDER.indexOf(a) - MONTH_ORDER.indexOf(b));

        return res.status(200).send({
            data: months.map((deliveryMonth) => ({ deliveryMonth })),
            type: "success",
        });
    } catch (error) {
        console.error("Error fetching delivery months:", error);
        return res.status(500).send({ message: "Failed to fetch delivery months", type: "error" });
    }
};