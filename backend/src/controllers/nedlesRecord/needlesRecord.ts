import type { Request, Response } from "express"
import { randomUUID } from "crypto"
import prisma from "../../database/prismaClient/prisma"


type Change = {
    factory: string
    month: string
    needle: string
    quantity: number | null
}

// master data (same as the frontend NEEDLE_GROUPS)
const GROUPS = [
    { key: "DB", label: "PLLAIN M/C" },
    { key: "DC", label: "OVERLOCK M/C" },
    { key: "UY", label: "FLATLOCK M/C" },
    { key: "OTHERS", label: "OTHERS M/C" },
]

// [code, size, groupKey]
const NEEDLES: [string, number, string][] = [
    ["DB-8", 8, "DB"],
    ["DB-9", 9, "DB"],
    ["DB-11", 11, "DB"],
    ["DB-12", 12, "DB"],
    ["DB-14", 14, "DB"],
    ["DC-8", 8, "DC"],
    ["DC-9", 9, "DC"],
    ["DC-10", 10, "DC"],
    ["DC-11", 11, "DC"],
    ["DC-12", 12, "DC"],
    ["UY-8", 8, "UY"],
    ["UY-9", 9, "UY"],
    ["UY-11", 11, "UY"],
    ["UY-12", 12, "UY"],
    ["UY-14", 14, "UY"],
    ["DPX5-11", 11, "OTHERS"],
    ["DPX5-12", 12, "OTHERS"],
    ["DPX17-09", 9, "OTHERS"],
    ["DPX17-11", 11, "OTHERS"],
    ["DPX17-12", 12, "OTHERS"],
    ["DPX17-14", 14, "OTHERS"],
    ["DPX5-9", 9, "OTHERS"],
    ["TVX5-11", 11, "OTHERS"],
    ["UOX11", 11, "OTHERS"],
    ["UOX14", 14, "OTHERS"],
    ["UOX16", 16, "OTHERS"],
    ["TVX11", 11, "OTHERS"],
]

const keyOf = (factory: string, month: string, needle: string) =>
    `${factory}|${month}|${needle}`

export const saveNeedleRecords = async (req: Request, res: Response) => {
    try {
        const raw: Change[] = req.body?.changes ?? []

        // the same cell twice -> the last one wins
        const unique = new Map<string, Change>()

        raw.forEach((item) => {
            unique.set(keyOf(item.factory, item.month, item.needle), {
                factory: item.factory,
                month: item.month,
                needle: item.needle,
                quantity: item.quantity ? item.quantity : null, // 0 / undefined -> null
            })
        })

        const changes = Array.from(unique.values())

        if (changes.length === 0) {
            return res.status(200).json({
                success: true,
                message: "Nothing to save.",
                inserted: 0,
                updated: 0,
                deleted: 0,
                skipped: 0,
            })
        }

        const batchId = randomUUID()
        const user = (req as any).user
        const changedBy: string | null =
            user?.id?.toString() ?? user?.name ?? user?.email ?? null

        const result = await prisma.$transaction(
            async (tx) => {
                // make sure the needle master rows exist (skips the ones already there)
                await tx.needleGroup.createMany({
                    data: GROUPS.map((group, index) => ({
                        key: group.key,
                        label: group.label,
                        sortOrder: index,
                    })),
                    skipDuplicates: true,
                })

                await tx.needle.createMany({
                    data: NEEDLES.map(([code, size, groupKey], index) => ({
                        code,
                        size,
                        groupKey,
                        sortOrder: index + 1,
                    })),
                    skipDuplicates: true,
                })

                // current values (a slightly wider fetch, filtered in memory)
                const existing = await tx.needleUsage.findMany({
                    where: {
                        factory: { in: Array.from(new Set(changes.map((c) => c.factory))) },
                        month: { in: Array.from(new Set(changes.map((c) => c.month))) },
                        needleCode: { in: Array.from(new Set(changes.map((c) => c.needle))) },
                    },
                })

                const current = new Map<string, number>()

                existing.forEach((row) =>
                    current.set(keyOf(row.factory, row.month, row.needleCode), row.quantity),
                )

                const logs: {
                    batchId: string
                    factory: string
                    month: string
                    needleCode: string
                    oldQuantity: number | null
                    newQuantity: number | null
                    changedBy: string | null
                }[] = []

                let inserted = 0
                let updated = 0
                let deleted = 0
                let skipped = 0

                for (const change of changes) {
                    const key = keyOf(change.factory, change.month, change.needle)
                    const before = current.has(key) ? (current.get(key) as number) : null
                    const after = change.quantity

                    // nothing really changed
                    if (before === after) {
                        skipped += 1
                        continue
                    }

                    if (after === null) {
                        // cleared cell -> delete the row
                        await tx.needleUsage.deleteMany({
                            where: {
                                factory: change.factory,
                                month: change.month,
                                needleCode: change.needle,
                            },
                        })

                        deleted += 1
                    } else {
                        await tx.needleUsage.upsert({
                            where: {
                                factory_month_needleCode: {
                                    factory: change.factory,
                                    month: change.month,
                                    needleCode: change.needle,
                                },
                            },
                            create: {
                                factory: change.factory,
                                month: change.month,
                                needleCode: change.needle,
                                quantity: after,
                            },
                            update: { quantity: after },
                        })

                        if (before === null) inserted += 1
                        else updated += 1
                    }

                    logs.push({
                        batchId,
                        factory: change.factory,
                        month: change.month,
                        needleCode: change.needle,
                        oldQuantity: before,
                        newQuantity: after,
                        changedBy,
                    })
                }

                if (logs.length) {
                    await tx.needleUsageLog.createMany({ data: logs })
                }

                return { inserted, updated, deleted, skipped }
            },
            { maxWait: 10000, timeout: 60000 },
        )

        return res.status(200).json({
            success: true,
            message: "Needle records saved.",
            batchId,
            ...result,
        })
    } catch (error) {
        console.error("saveNeedleRecords error:", error)

        return res.status(500).json({
            success: false,
            message: "Failed to save needle records.",
        })
    }
}