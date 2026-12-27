import type { Request, Response } from "express";
import prisma from "../../database/prismaClient/prisma";

const MOVEMENT_TYPES = {
    IN: "Received From Spinning",
    OUT: "Return To Spinning",
} as const;

const ORDER_TYPES = {
    KNITTING: "knittingOrder",
    YARN_DYEING: "yarnDyeingOrder",
    AOP: "aopOrder",
    DYEING: "dyeingOrder",
} as const;

const VALID_ORDER_TYPES: readonly string[] = Object.values(ORDER_TYPES);

const BASE_ORDER_TYPES: string[] = [
    ORDER_TYPES.KNITTING,
    ORDER_TYPES.YARN_DYEING,
];

// Batch number is obtained ONLY from Finish Received delivery records.
const YD_FINISH_TYPE = "Finish Received";
const YD_BATCH_FIELD = "batchNo";

const ASSIGNED_STATUS = "ASSIGNED";
const EPSILON = 0.0005;

const clean = (v: unknown) => String(v ?? "").trim();
const norm = (v: unknown) => clean(v).toLowerCase();
const isBlank = (v: string) => v === "" || v.toLowerCase() === "null";
const round3 = (n: number) => Number(n.toFixed(3));

const rowIdOf = (c: { styleRequirementRowId: unknown }): number | null => {
    const raw = c.styleRequirementRowId;

    return raw === null || raw === undefined || Number.isNaN(Number(raw))
        ? null
        : Number(raw);
};

type Warning = {
    type: string;
    key: unknown;
    quantity: number;
};

type RawYarnRow = {
    piNo: string;
    lotNo: string;
    yarnCount: string;
    yarnComposition: string;
    physicalQuantity: number;
    assignedQuantity: number;
    totalQuantity: number;
};

type YdLot = {
    ydBatch: string;
    lotNo: string;
    yarnCount: string;
    yarnComposition: string;
    yarnCompositions: string[];
    piNo: string;
    piNos: string[];
    colors: string[];
    styleRequirementRowIds: number[];
    bookedQuantity: number;
    usedQuantity: number;
    availableQuantity: number;
};

type YdBatch = {
    batchNo: string;
    lotNo: string;
    batchType: "batch" | "lot";
    finishReceivedQuantity: number;
    piNo: string;
    styleRequirementRowIds: number[];
    lots: {
        lotNo: string;
        yarnCount: string;
        yarnComposition: string;
        piNo: string;
    }[];
};

type JobLot = {
    lotNo: string;
    yarnCount: string;
    yarnComposition: string;
    yarnCompositions: string[];
    piNo: string;
    piNos: string[];
    sources: string[];
    styleRequirementRowIds: number[];
    workOrderQuantity: number;
    availableQuantity: number | null;
};

type PrefillLine = {
    lotNo: string;
    yarnCount: string;
    yarnComposition: string;
    piNo: string;
    qty: number;
};

type PrefillRow = {
    styleRequirementRowId: number;
    sourceOrderType?: string | null;
    lines: PrefillLine[];
};

type Prefill = {
    sourceOrderType: string | null;
    rows: PrefillRow[];
};

const EMPTY_PREFILL: Prefill = {
    sourceOrderType: null,
    rows: [],
};

type Line = {
    rowId: number | null;
    lotNo: string;
    yarnCount: string;
    yarnComposition: string;
    piNo: string;
    qty: number;
};

type CompLike = {
    styleRequirementRowId: unknown;
    lotNo: unknown;
    yarnCount: unknown;
    yarnComposition: unknown;
    piId: unknown;
    workOrderQty: unknown;
    yarnColors: {
        lotNo: unknown;
        yarnCount: unknown;
        piId: unknown;
        qty: unknown;
    }[];
};

type JobComp = CompLike & {
    status?: unknown;
    workOrder: {
        id: number;
        orderType: string;
        createdAt: Date;
    };
};

const COMP_LINE_SELECT = {
    styleRequirementRowId: true,
    lotNo: true,
    yarnCount: true,
    yarnComposition: true,
    piId: true,
    workOrderQty: true,
    yarnColors: {
        select: {
            lotNo: true,
            yarnCount: true,
            piId: true,
            qty: true,
        },
    },
} as const;

// Cancelled work orders are never considered active reservations or base orders.
const cancelFilter = () => ({
    isCancelled: false,
});

const workOrderFilter = (orderType?: string) => ({
    ...(orderType ? { orderType } : {}),
    ...cancelFilter(),
});

// -----------------------------------------------------------------------------
// LINE HELPERS
// -----------------------------------------------------------------------------

// A composition's quantity is counted ONCE:
// - if its yarn colors carry quantity, the colors' quantities are used and the
//   composition's own workOrderQty is NOT added again (it would double count);
// - otherwise the composition's workOrderQty is used.
// The composition's own lot is still returned (qty 0 when colors carry the qty)
// so lot identification keeps working.
const toLines = (c: CompLike): Line[] => {
    const rowId = rowIdOf(c);

    const rawYarnComposition = clean(c.yarnComposition);
    const yarnComposition = isBlank(rawYarnComposition)
        ? ""
        : rawYarnComposition;

    const lines: Line[] = [];

    const push = (
        lot: unknown,
        count: unknown,
        pi: unknown,
        qty: unknown
    ) => {
        const lotNo = clean(lot);

        if (isBlank(lotNo)) return;

        const rawCount = clean(count);
        const rawPi = clean(pi);
        const quantity = Number(qty);

        lines.push({
            rowId,
            lotNo,
            yarnCount: isBlank(rawCount) ? "" : rawCount,
            yarnComposition,
            piNo: isBlank(rawPi) ? "" : rawPi,
            qty: Number.isFinite(quantity) && quantity > 0 ? quantity : 0,
        });
    };

    const colors = c.yarnColors ?? [];
    const colorsCarryQty = colors.some((color) => Number(color.qty) > 0);

    push(
        c.lotNo,
        c.yarnCount,
        c.piId,
        colorsCarryQty ? 0 : c.workOrderQty
    );

    for (const color of colors) {
        push(color.lotNo, color.yarnCount, color.piId, color.qty);
    }

    return lines;
};

const bucketKey = (l: Line) =>
    JSON.stringify([
        norm(l.piNo),
        norm(l.lotNo),
        norm(l.yarnCount),
    ]);

const lotCountKey = (l: { lotNo: string; yarnCount: string }) =>
    JSON.stringify([
        norm(l.lotNo),
        norm(l.yarnCount),
    ]);

// The base type is decided by the earliest ACTIVE knitting / yarn dyeing order.
const findBaseOrderType = (comps: JobComp[]): string | null => {
    let best: {
        type: string;
        time: number;
        id: number;
    } | null = null;

    for (const c of comps) {
        const wo = c.workOrder;

        if (!wo || !BASE_ORDER_TYPES.includes(wo.orderType)) continue;

        const time = new Date(wo.createdAt).getTime();

        if (
            !best ||
            time < best.time ||
            (time === best.time && wo.id < best.id)
        ) {
            best = {
                type: wo.orderType,
                time,
                id: wo.id,
            };
        }
    }

    return best?.type ?? null;
};

// Owner of the quantity inside a group: the base type when a knitting / yarn
// dyeing order exists, otherwise the earliest order of any type.
const findOwnerOrderType = (comps: JobComp[]): string | null => {
    const base = findBaseOrderType(comps);

    if (base) return base;

    let best: {
        type: string;
        time: number;
        id: number;
    } | null = null;

    for (const c of comps) {
        const wo = c.workOrder;

        if (!wo) continue;

        const time = new Date(wo.createdAt).getTime();

        if (
            !best ||
            time < best.time ||
            (time === best.time && wo.id < best.id)
        ) {
            best = {
                type: wo.orderType,
                time,
                id: wo.id,
            };
        }
    }

    return best?.type ?? null;
};

// -----------------------------------------------------------------------------
// 0. PI + YARN COMPOSITION LOOKUP
// -----------------------------------------------------------------------------

type PiLookup = {
    pi: Map<string, string[]>;
    yarnComposition: Map<string, string[]>;
};

const getPiLookup = async (): Promise<PiLookup> => {
    const grouped = await prisma.spinningYarnMovement.groupBy({
        by: ["yarnPoItemsId", "lotNo", "yarnCount"],
        where: {
            movementType: {
                equals: MOVEMENT_TYPES.IN,
                mode: "insensitive",
            },
            yarnPoItemsId: { not: null },
        },
        _sum: {
            movementQty: true,
        },
    });

    const itemIds = [
        ...new Set(
            grouped
                .map((g) => g.yarnPoItemsId)
                .filter((id): id is number => id !== null)
        ),
    ];

    const items = itemIds.length
        ? await prisma.yarnPoItems.findMany({
              where: {
                  id: { in: itemIds },
              },
              select: {
                  id: true,
                  composition: true,
                  yarnPo: {
                      select: {
                          piNo: true,
                      },
                  },
              },
          })
        : [];

    const piByItem = new Map<number, string>(
        items.map((item) => [
            item.id,
            clean(item.yarnPo?.piNo),
        ])
    );

    const compByItem = new Map<number, string>(
        items.map((item) => [
            item.id,
            clean(item.composition),
        ])
    );

    const piSets = new Map<string, Set<string>>();
    const compSets = new Map<string, Set<string>>();

    for (const g of grouped) {
        if (g.yarnPoItemsId === null) continue;

        const key = JSON.stringify([
            norm(g.lotNo),
            norm(g.yarnCount),
        ]);

        const piNo = piByItem.get(g.yarnPoItemsId);

        if (piNo && !isBlank(piNo)) {
            const set = piSets.get(key) ?? new Set<string>();
            set.add(piNo);
            piSets.set(key, set);
        }

        const comp = compByItem.get(g.yarnPoItemsId);

        if (comp && !isBlank(comp)) {
            const set = compSets.get(key) ?? new Set<string>();
            set.add(comp);
            compSets.set(key, set);
        }
    }

    const toSortedMap = (
        sets: Map<string, Set<string>>
    ): Map<string, string[]> => {
        const map = new Map<string, string[]>();

        for (const [key, set] of sets) {
            map.set(key, Array.from(set).sort());
        }

        return map;
    };

    return {
        pi: toSortedMap(piSets),
        yarnComposition: toSortedMap(compSets),
    };
};

const resolvePi = (
    piNo: string,
    lotNo: string,
    yarnCount: string,
    lookup: PiLookup
): string => {
    if (!isBlank(piNo)) return piNo;

    const list = lookup.pi.get(
        lotCountKey({ lotNo, yarnCount })
    );

    return list?.length === 1 ? list[0]! : "";
};

const resolveYarnComposition = (
    value: string,
    lotNo: string,
    yarnCount: string,
    lookup: PiLookup
): string => {
    if (!isBlank(value)) return value;

    const list = lookup.yarnComposition.get(
        lotCountKey({ lotNo, yarnCount })
    );

    return list?.length === 1 ? list[0]! : "";
};

// "30/1", "30/1 CARD" and "30/1 CARDED" are matched as the same count
const baseCount = (value: string) => {
    const match = norm(value).match(/^\d+(\.\d+)?\s*\/\s*\d+/);

    return match ? match[0].replace(/\s/g, "") : norm(value);
};

const stockKey = (piNo: string, lotNo: string, yarnCount: string) =>
    JSON.stringify([norm(piNo), norm(lotNo), baseCount(yarnCount)]);

const poolKeyOf = (lotNo: string, yarnCount: string) =>
    JSON.stringify([norm(lotNo), baseCount(yarnCount)]);

// -----------------------------------------------------------------------------
// 1. RAW YARN RESERVATIONS
//
// Only what is still to be delivered stays reserved:
//   reserved = assigned qty - qty already delivered for that composition
// The work order being edited reserves nothing.
// -----------------------------------------------------------------------------

// Same start as the yarn stock table
const STOCK_START_DATE = new Date("2026-12-11");

// End of today in Bangladesh (UTC+6)
const getStockAsOfDate = (): Date => {
    const date = new Date(Date.now() + 6 * 60 * 60 * 1000);
    date.setUTCHours(23, 59, 59, 999);
    return date;
};

const DELIVERY = {
    TO_KNITTING: "yarn delivery",
    FROM_KNITTING: "yarn return",
    TO_YD: "yarn delivery for yarn dye",
    FROM_YD: "yarn return from yarn dye",
} as const;

// A yarn color without its own count / PI uses the composition's
const withColorDefaults = <T extends CompLike>(c: T): T => ({
    ...c,
    yarnColors: c.yarnColors.map((color) => ({
        ...color,
        yarnCount: isBlank(clean(color.yarnCount)) ? c.yarnCount : color.yarnCount,
        piId: isBlank(clean(color.piId)) ? c.piId : color.piId,
    })),
});

const getRawAssignedLines = async (
    excludeWorkOrderId: number | null,
    lookup: PiLookup,
    asOfDate: Date
): Promise<Line[]> => {
    const comps = await prisma.composition.findMany({
        where: {
            workOrder: {
                orderType: { in: BASE_ORDER_TYPES },
                ...cancelFilter(),
            },
        },
        select: {
            ...COMP_LINE_SELECT,
            status: true,
            deliveries: {
                where: {
                    deliveryDate: { gte: STOCK_START_DATE, lte: asOfDate },
                },
                select: { deliveryQty: true, deliveryType: true },
            },
            workOrder: {
                select: {
                    id: true,
                    jobNo: true,
                    orderType: true,
                    createdAt: true,
                },
            },
        },
    });

    const byGroup = new Map<string, typeof comps>();

    for (const c of comps) {
        const rowId = rowIdOf(c);

        const key = JSON.stringify([
            norm(c.workOrder.jobNo),
            rowId === null ? `wo:${c.workOrder.id}` : rowId,
        ]);

        const list = byGroup.get(key) ?? [];
        list.push(c);
        byGroup.set(key, list);
    }

    const resolvedLines = (c: (typeof comps)[number]): Line[] =>
        toLines(withColorDefaults(c)).map((line) => ({
            ...line,
            piNo: resolvePi(line.piNo, line.lotNo, line.yarnCount, lookup),
        }));

    const lines: Line[] = [];

    for (const groupComps of byGroup.values()) {
        // The edited order stays here so the base type is identified correctly
        const baseType = findBaseOrderType(
            groupComps as unknown as JobComp[]
        );

        const baseKeys = new Set<string>();

        for (const c of groupComps) {
            if (c.workOrder.orderType !== baseType) continue;

            for (const line of resolvedLines(c)) {
                baseKeys.add(lotCountKey(line));
            }
        }

        for (const c of groupComps) {
            if (norm(c.status) !== norm(ASSIGNED_STATUS)) continue;
            if (c.workOrder.id === excludeWorkOrderId) continue;

            const isBase = c.workOrder.orderType === baseType;

            let delivered = c.deliveries.reduce((sum, d) => {
                const type = norm(d.deliveryType);

                return type === DELIVERY.TO_KNITTING || type === DELIVERY.TO_YD
                    ? sum + Number(d.deliveryQty ?? 0)
                    : sum;
            }, 0);

            for (const line of resolvedLines(c)) {
                if (!isBase && baseKeys.has(lotCountKey(line))) continue;

                const used = Math.min(line.qty, delivered);
                delivered -= used;
                lines.push({ ...line, qty: line.qty - used });
            }
        }
    }

    return lines;
};

// -----------------------------------------------------------------------------
// 2. RAW YARN INVENTORY
//
//   physical  = received - returned to spinning - delivered + returned from knitting
//   available = physical - reserved
// Dyed yarn (returned from dyeing) is not raw yarn and is never added.
// While editing, the edited order's own deliveries are not deducted.
// -----------------------------------------------------------------------------

const getRawYarnInventory = async (
    excludeWorkOrderId: number | null,
    lookup: PiLookup
): Promise<{
    data: RawYarnRow[];
    warnings: Warning[];
}> => {
    const asOfDate = getStockAsOfDate();

    const [movements, deliveries, assignedLines] = await Promise.all([
        prisma.spinningYarnMovement.findMany({
            where: {
                movementDate: { gte: STOCK_START_DATE, lte: asOfDate },
            },
            select: {
                movementType: true,
                movementQty: true,
                lotNo: true,
                yarnCount: true,
                yarnPoItems: {
                    select: {
                        composition: true,
                        yarnCount: true,
                        yarnPo: { select: { piNo: true } },
                    },
                },
            },
        }),

        prisma.deliveries.findMany({
            where: {
                deliveryDate: { gte: STOCK_START_DATE, lte: asOfDate },
            },
            select: {
                yarnId: true,
                piId: true,
                lotNo: true,
                yarnCount: true,
                batchNo: true,
                deliveryQty: true,
                deliveryType: true,
                composition: {
                    select: {
                        workOrderId: true,
                        piId: true,
                        lotNo: true,
                        yarnCount: true,
                        yarnColors: {
                            select: { lotNo: true, yarnCount: true },
                        },
                    },
                },
            },
        }),

        getRawAssignedLines(excludeWorkOrderId, lookup, asOfDate),
    ]);

    // Yarn dye deliveries keep lot / PI / count on the color booking
    const isYarnDye = (type: unknown) =>
        norm(type) === DELIVERY.TO_YD || norm(type) === DELIVERY.FROM_YD;

    const bookingIds = deliveries
        .filter((d) => isYarnDye(d.deliveryType))
        .map((d) => d.yarnId);

    const bookings = bookingIds.length
        ? await prisma.yarnColorBooking.findMany({
              where: { id: { in: bookingIds } },
              select: { id: true, lotNo: true, piId: true, yarnCount: true },
          })
        : [];

    const bookingById = new Map(bookings.map((b) => [b.id, b]));

    const first = (...values: unknown[]) =>
        values.map(clean).find((v) => !isBlank(v)) ?? "";

    const resolved = deliveries.map((d) => {
        const comp = d.composition;
        const booking = isYarnDye(d.deliveryType)
            ? bookingById.get(d.yarnId)
            : undefined;

        const lotNo = first(booking?.lotNo, d.lotNo, comp?.lotNo);

        const colorCount = comp?.yarnColors.find(
            (color) => norm(color.lotNo) === norm(lotNo)
        )?.yarnCount;

        const yarnCount = first(
            booking?.yarnCount,
            d.yarnCount,
            comp?.yarnCount,
            colorCount
        );

        const piNo = resolvePi(
            first(booking?.piId, d.piId, comp?.piId),
            lotNo,
            yarnCount,
            lookup
        );

        return { d, piNo, lotNo, yarnCount };
    });

    // Batches that came back from dyeing
    const batchKey = (lotNo: string, batchNo: unknown) =>
        JSON.stringify([norm(lotNo), norm(batchNo)]);

    const dyedBatches = new Set(
        resolved
            .filter(
                ({ d }) =>
                    norm(d.deliveryType) === DELIVERY.FROM_YD &&
                    !isBlank(clean(d.batchNo))
            )
            .map(({ d, lotNo }) => batchKey(lotNo, d.batchNo))
    );

    type Balance = {
        piNo: string;
        lotNo: string;
        yarnCount: string;
        yarnComposition: string;
        physicalQuantity: number;
    };

    const balances = new Map<string, Balance>();

    const addStock = (
        piNo: string,
        lotNo: string,
        yarnCount: string,
        yarnComposition: string,
        qty: number
    ) => {
        const key = stockKey(piNo, lotNo, yarnCount);

        const current = balances.get(key) ?? {
            piNo,
            lotNo,
            yarnCount,
            yarnComposition: "",
            physicalQuantity: 0,
        };

        current.physicalQuantity += qty;
        current.yarnComposition ||= yarnComposition;
        balances.set(key, current);
    };

    for (const m of movements) {
        const type = norm(m.movementType);
        const qty = Number(m.movementQty ?? 0);

        const sign =
            type === norm(MOVEMENT_TYPES.IN)
                ? 1
                : type === norm(MOVEMENT_TYPES.OUT)
                  ? -1
                  : 0;

        const lotNo = first(m.lotNo);
        const yarnCount = first(m.yarnCount, m.yarnPoItems?.yarnCount);

        if (!sign || !lotNo || !yarnCount) continue;

        addStock(
            first(m.yarnPoItems?.yarnPo?.piNo),
            lotNo,
            yarnCount,
            first(m.yarnPoItems?.composition),
            sign * qty
        );
    }

    // Delivered without a PI: taken from the same lot + count
    const poolDelivered = new Map<string, number>();

    for (const { d, piNo, lotNo, yarnCount } of resolved) {
        const type = norm(d.deliveryType);

        const sign =
            type === DELIVERY.TO_KNITTING || type === DELIVERY.TO_YD
                ? -1
                : type === DELIVERY.FROM_KNITTING
                  ? 1
                  : 0;

        if (!sign || !lotNo || !yarnCount) continue;
        if (d.composition && d.composition.workOrderId === excludeWorkOrderId) continue;

        // Dyed yarn going to / coming from knitting is not raw stock
        if (type !== DELIVERY.TO_YD && dyedBatches.has(batchKey(lotNo, d.batchNo))) {
            continue;
        }

        const qty = Number(d.deliveryQty ?? 0);

        if (piNo) {
            addStock(piNo, lotNo, yarnCount, "", sign * qty);
        } else {
            const key = poolKeyOf(lotNo, yarnCount);
            poolDelivered.set(key, (poolDelivered.get(key) ?? 0) - sign * qty);
        }
    }

    // Assigned quantities:
    // exact PI + lot + count when PI is known;
    // lot + count pool when PI cannot be resolved.
    const exactAssigned = new Map<string, number>();
    const poolAssigned = new Map<string, number>();

    for (const line of assignedLines) {
        if (line.qty <= 0 || !line.lotNo || !line.yarnCount) continue;

        const map = line.piNo ? exactAssigned : poolAssigned;
        const key = line.piNo
            ? stockKey(line.piNo, line.lotNo, line.yarnCount)
            : poolKeyOf(line.lotNo, line.yarnCount);

        map.set(key, (map.get(key) ?? 0) + line.qty);
    }

    const sortedEntries = Array.from(balances.entries()).sort(
        ([, a], [, b]) =>
            a.lotNo.localeCompare(b.lotNo) ||
            a.yarnCount.localeCompare(b.yarnCount) ||
            a.piNo.localeCompare(b.piNo)
    );

    // Total shortage of each lot + count, from ALL PIs:
    // over-delivered / over-assigned PIs and records without a PI
    const shortage = new Map<string, number>();

    const addShortage = (key: string, qty: number) => {
        if (qty > 0) shortage.set(key, (shortage.get(key) ?? 0) + qty);
    };

    for (const [key, qty] of poolDelivered) addShortage(key, qty);
    for (const [key, qty] of poolAssigned) addShortage(key, qty);

    const rows = sortedEntries.map(([key, b]) => {
        const reserved = exactAssigned.get(key) ?? 0;
        const free = b.physicalQuantity - reserved;

        exactAssigned.delete(key);
        addShortage(poolKeyOf(b.lotNo, b.yarnCount), -free);

        return { ...b, available: Math.max(free, 0) };
    });

    // Reservations that have no stock row at all
    for (const [key, qty] of exactAssigned) {
        const [, lot, count] = JSON.parse(key) as string[];
        addShortage(JSON.stringify([lot, count]), qty);
    }

    const data: RawYarnRow[] = [];
    const warnings: Warning[] = [];

    for (const row of rows) {
        const key = poolKeyOf(row.lotNo, row.yarnCount);

        // The lot's shortage is taken from the PIs that still show stock
        const take = Math.min(shortage.get(key) ?? 0, row.available);

        if (take > 0) {
            row.available -= take;
            shortage.set(key, shortage.get(key)! - take);
        }

        if (row.available > EPSILON) {
            data.push({
                piNo: row.piNo,
                lotNo: row.lotNo,
                yarnCount: row.yarnCount,
                yarnComposition: row.yarnComposition,
                physicalQuantity: round3(row.physicalQuantity),
                assignedQuantity: round3(
                    Math.max(row.physicalQuantity - row.available, 0)
                ),
                totalQuantity: round3(row.available),
            });
        }
    }

    for (const [key, qty] of shortage) {
        if (qty > EPSILON) {
            warnings.push({
                type: "LOT_STOCK_SHORTAGE",
                key: JSON.parse(key),
                quantity: round3(qty),
            });
        }
    }

    return {
        data,
        warnings,
    };
};

// -----------------------------------------------------------------------------
// 2. YARN DYEING LOTS
//
// Source: yarnColorBooking of active Yarn Dyeing work orders.
// This is separate from Finish Received delivery batches.
// -----------------------------------------------------------------------------

const getTargetUsage = async (
    jobNo: string,
    orderType: string,
    excludeWorkOrderId: number | null
): Promise<Map<string, number>> => {
    const comps = await prisma.composition.findMany({
        where: {
            workOrder: {
                jobNo,
                ...workOrderFilter(orderType),
            },
        },
        select: {
            ...COMP_LINE_SELECT,
            status: true,
            workOrderId: true,
        },
    });

    const used = new Map<string, number>();

    for (const c of comps) {
        // Only ASSIGNED active work orders reserve the booked quantity.
        if (c.status !== ASSIGNED_STATUS) continue;

        // Do not count the work order currently being edited.
        if (
            excludeWorkOrderId !== null &&
            c.workOrderId === excludeWorkOrderId
        ) {
            continue;
        }

        for (const line of toLines(c)) {
            const key = lotCountKey(line);

            used.set(
                key,
                (used.get(key) ?? 0) + line.qty
            );
        }
    }

    return used;
};

const getYarnDyeingLots = async (
    jobNo: string,
    orderType: string,
    excludeWorkOrderId: number | null,
    lookup: PiLookup
): Promise<YdLot[]> => {
    const [bookings, usage] = await Promise.all([
        prisma.yarnColorBooking.findMany({
            where: {
                lotNo: {
                    not: null,
                },
                composition: {
                    workOrder: {
                        jobNo,
                        ...workOrderFilter(ORDER_TYPES.YARN_DYEING),
                    },
                },
            },
            select: {
                lotNo: true,
                yarnCount: true,
                piId: true,
                color: true,
                qty: true,
                composition: {
                    select: {
                        yarnComposition: true,
                        styleRequirementRowId: true,
                    },
                },
            },
        }),

        getTargetUsage(
            jobNo,
            orderType,
            excludeWorkOrderId
        ),
    ]);

    const lots = new Map<
        string,
        {
            lotNo: string;
            yarnCount: string;
            pis: Set<string>;
            comps: Set<string>;
            colors: Set<string>;
            rowIds: Set<number>;
            bookedQuantity: number;
        }
    >();

    for (const b of bookings) {
        const lotNo = clean(b.lotNo);
        const yarnCount = clean(b.yarnCount);

        if (isBlank(lotNo)) continue;

        const key = JSON.stringify([
            norm(lotNo),
            norm(yarnCount),
        ]);

        const entry =
            lots.get(key) ??
            {
                lotNo,
                yarnCount: isBlank(yarnCount) ? "" : yarnCount,
                pis: new Set<string>(),
                comps: new Set<string>(),
                colors: new Set<string>(),
                rowIds: new Set<number>(),
                bookedQuantity: 0,
            };

        const qty = Number(b.qty ?? 0);

        if (Number.isFinite(qty) && qty > 0) {
            entry.bookedQuantity += qty;
        }

        const color = clean(b.color);
        if (!isBlank(color)) entry.colors.add(color);

        const pi = clean(b.piId);
        if (!isBlank(pi)) entry.pis.add(pi);

        const yc = clean(b.composition?.yarnComposition);
        if (!isBlank(yc)) entry.comps.add(yc);

        const rid = rowIdOf({
            styleRequirementRowId:
                b.composition?.styleRequirementRowId,
        });

        if (rid !== null) entry.rowIds.add(rid);

        lots.set(key, entry);
    }

    return Array.from(lots.entries())
        .map(([key, l]) => {
            const used = usage.get(key) ?? 0;
            const piNos = Array.from(l.pis).sort();

            const piNo =
                piNos.length === 1
                    ? piNos[0]!
                    : resolvePi(
                          "",
                          l.lotNo,
                          l.yarnCount,
                          lookup
                      );

            const yarnCompositions = Array.from(l.comps).sort();

            const yarnComposition =
                yarnCompositions.length === 1
                    ? yarnCompositions[0]!
                    : resolveYarnComposition(
                          "",
                          l.lotNo,
                          l.yarnCount,
                          lookup
                      );

            return {
                ydBatch: l.lotNo,
                lotNo: l.lotNo,
                yarnCount: l.yarnCount,
                yarnComposition,
                yarnCompositions:
                    yarnCompositions.length > 0
                        ? yarnCompositions
                        : yarnComposition
                          ? [yarnComposition]
                          : [],
                piNo,
                piNos:
                    piNos.length > 0
                        ? piNos
                        : piNo
                          ? [piNo]
                          : [],
                colors: Array.from(l.colors).sort(),
                styleRequirementRowIds: Array.from(
                    l.rowIds
                ).sort((a, b) => a - b),
                bookedQuantity: round3(l.bookedQuantity),
                usedQuantity: round3(
                    Math.min(used, l.bookedQuantity)
                ),
                availableQuantity: round3(
                    Math.max(l.bookedQuantity - used, 0)
                ),
            };
        })
        .filter(
            (l) => l.availableQuantity > EPSILON
        )
        .sort(
            (a, b) =>
                a.lotNo.localeCompare(b.lotNo) ||
                a.yarnCount.localeCompare(b.yarnCount)
        );
};

// -----------------------------------------------------------------------------
// 3. YARN DYEING FINISH RECEIVED BATCHES
//
// IMPORTANT:
// Batch number is read from deliveries.batchNo ONLY.
// The delivery must have deliveryType = "Finish Received".
// No batch number is taken from yarnColorBooking.
// -----------------------------------------------------------------------------

const getYdFinishBatches = async (
    jobNo: string,
    lookup: PiLookup
): Promise<{
    data: YdBatch[];
    warnings: Warning[];
}> => {
    try {
        const comps: any[] = await prisma.composition.findMany({
            where: {
                workOrder: {
                    jobNo,
                    ...workOrderFilter(ORDER_TYPES.YARN_DYEING),
                },
            },
            select: {
                ...COMP_LINE_SELECT,
                deliveries: {
                    where: {
                        deliveryType: {
                            equals: YD_FINISH_TYPE,
                            mode: "insensitive",
                        },
                    },
                    select: {
                        deliveryQty: true,
                        [YD_BATCH_FIELD]: true,
                        lotNo: true,
                    },
                },
            },
        } as any);

        const batches = new Map<
            string,
            {
                batchNo: string;
                lotNo: string;
                batchType: "batch" | "lot";
                qty: number;
                rowIds: Set<number>;
                lots: Map<
                    string,
                    {
                        lotNo: string;
                        yarnCount: string;
                        yarnComposition: string;
                        piNo: string;
                    }
                >;
            }
        >();

        for (const c of comps) {
            const lines = toLines(c);
            const rowId = rowIdOf(c);

            // These delivery records are the ONLY source of batch numbers.
            for (const d of c.deliveries ?? []) {
                const rawBatchNo = clean(d[YD_BATCH_FIELD]);
                const rawLotNo = clean(d.lotNo);

                const batchNo = !isBlank(rawBatchNo)
                    ? rawBatchNo
                    : rawLotNo;

                if (isBlank(batchNo)) continue;

                const batchType: "batch" | "lot" =
                    !isBlank(rawBatchNo) ? "batch" : "lot";

                // Preserve grouping by batch number and type.
                const key = JSON.stringify([
                    norm(batchNo),
                    batchType,
                ]);

                const entry =
                    batches.get(key) ??
                    {
                        batchNo,
                        lotNo: isBlank(rawLotNo) ? "" : rawLotNo,
                        batchType,
                        qty: 0,
                        rowIds: new Set<number>(),
                        lots: new Map(),
                    };

                const deliveryQty = Number(d.deliveryQty ?? 0);

                if (
                    Number.isFinite(deliveryQty) &&
                    deliveryQty > 0
                ) {
                    entry.qty += deliveryQty;
                }

                if (rowId !== null) {
                    entry.rowIds.add(rowId);
                }

                for (const line of lines) {
                    entry.lots.set(
                        lotCountKey(line),
                        {
                            lotNo: line.lotNo,
                            yarnCount: line.yarnCount,
                            yarnComposition: resolveYarnComposition(
                                line.yarnComposition,
                                line.lotNo,
                                line.yarnCount,
                                lookup
                            ),
                            piNo: resolvePi(
                                line.piNo,
                                line.lotNo,
                                line.yarnCount,
                                lookup
                            ),
                        }
                    );
                }

                batches.set(key, entry);
            }
        }

        const data: YdBatch[] = Array.from(batches.values())
            .map((b) => {
                const lots = Array.from(b.lots.values());

                const pis = [
                    ...new Set(
                        lots
                            .map((l) => l.piNo)
                            .filter((p) => !isBlank(p))
                    ),
                ];

                return {
                    batchNo: b.batchNo,
                    lotNo: b.lotNo,
                    batchType: b.batchType,
                    finishReceivedQuantity: round3(b.qty),
                    piNo: pis.length === 1 ? pis[0]! : "",
                    styleRequirementRowIds: Array.from(
                        b.rowIds
                    ).sort((x, y) => x - y),
                    lots,
                };
            })
            .sort((a, b) =>
                a.batchNo.localeCompare(b.batchNo)
            );

        return {
            data,
            warnings: [],
        };
    } catch (error) {
        console.error(
            "Failed to read yarn dyeing Finish Received batches:",
            error
        );

        return {
            data: [],
            warnings: [
                {
                    type: "YD_BATCH_LOOKUP_FAILED",
                    key: YD_BATCH_FIELD,
                    quantity: 0,
                },
            ],
        };
    }
};

// -----------------------------------------------------------------------------
// 4. JOB LOTS
//
// workOrderQuantity is counted ONCE per style row: only the order type that owns
// the quantity (the earliest knitting / yarn dyeing order, otherwise the
// earliest order) contributes. Later orders of another type reuse the same lot
// quantity and must not be added on top of it.
// Lots, PI, composition and sources are still collected from every order.
// -----------------------------------------------------------------------------

const getJobLots = async (
    jobNo: string,
    lookup: PiLookup
): Promise<JobLot[]> => {
    const compositions = await prisma.composition.findMany({
        where: {
            workOrder: {
                jobNo,
                ...workOrderFilter(),
            },
        },
        select: {
            ...COMP_LINE_SELECT,
            workOrder: {
                select: {
                    id: true,
                    orderType: true,
                    createdAt: true,
                },
            },
        },
    });

    const lots = new Map<
        string,
        {
            lotNo: string;
            yarnCount: string;
            pis: Set<string>;
            comps: Set<string>;
            sources: Set<string>;
            rowIds: Set<number>;
            qty: number;
        }
    >();

    const add = (
        lotValue: unknown,
        countValue: unknown,
        piValue: unknown,
        compValue: unknown,
        source: string,
        rowId: number | null,
        qty: number
    ) => {
        const lotNo = clean(lotValue);
        const yarnCount = clean(countValue);

        if (isBlank(lotNo)) return;

        const key = JSON.stringify([
            norm(lotNo),
            norm(yarnCount),
        ]);

        const entry =
            lots.get(key) ??
            {
                lotNo,
                yarnCount: isBlank(yarnCount) ? "" : yarnCount,
                pis: new Set<string>(),
                comps: new Set<string>(),
                sources: new Set<string>(),
                rowIds: new Set<number>(),
                qty: 0,
            };

        const pi = clean(piValue);
        if (!isBlank(pi)) entry.pis.add(pi);

        const yc = clean(compValue);
        if (!isBlank(yc)) entry.comps.add(yc);

        if (source) entry.sources.add(source);

        if (rowId !== null) {
            entry.rowIds.add(rowId);
        }

        if (Number.isFinite(qty) && qty > 0) {
            entry.qty += qty;
        }

        lots.set(key, entry);
    };

    const byGroup = new Map<string, typeof compositions>();

    for (const c of compositions) {
        const rowId = rowIdOf(c);

        const key =
            rowId === null
                ? `wo:${c.workOrder.id}`
                : `row:${rowId}`;

        const list = byGroup.get(key) ?? [];
        list.push(c);
        byGroup.set(key, list);
    }

    for (const groupComps of byGroup.values()) {
        const ownerType = findOwnerOrderType(
            groupComps as unknown as JobComp[]
        );

        for (const c of groupComps) {
            const source = c.workOrder?.orderType ?? "";
            const rowId = rowIdOf(c);
            const countsQty = c.workOrder.orderType === ownerType;

            for (const line of toLines(c)) {
                add(
                    line.lotNo,
                    line.yarnCount,
                    line.piNo,
                    line.yarnComposition,
                    source,
                    rowId,
                    countsQty ? line.qty : 0
                );
            }
        }
    }

    return Array.from(lots.values())
        .map((l) => {
            const piNos = Array.from(l.pis).sort();

            const piNo =
                piNos.length === 1
                    ? piNos[0]!
                    : resolvePi(
                          "",
                          l.lotNo,
                          l.yarnCount,
                          lookup
                      );

            const yarnCompositions = Array.from(l.comps).sort();

            const yarnComposition =
                yarnCompositions.length === 1
                    ? yarnCompositions[0]!
                    : resolveYarnComposition(
                          "",
                          l.lotNo,
                          l.yarnCount,
                          lookup
                      );

            return {
                lotNo: l.lotNo,
                yarnCount: l.yarnCount,
                yarnComposition,
                yarnCompositions:
                    yarnCompositions.length > 0
                        ? yarnCompositions
                        : yarnComposition
                          ? [yarnComposition]
                          : [],
                piNo,
                piNos:
                    piNos.length > 0
                        ? piNos
                        : piNo
                          ? [piNo]
                          : [],
                sources: Array.from(l.sources).sort(),
                styleRequirementRowIds: Array.from(
                    l.rowIds
                ).sort((a, b) => a - b),
                workOrderQuantity: round3(l.qty),
                availableQuantity: null,
            };
        })
        .sort(
            (a, b) =>
                a.lotNo.localeCompare(b.lotNo) ||
                a.yarnCount.localeCompare(b.yarnCount)
        );
};

// -----------------------------------------------------------------------------
// 5. JOB CONTEXT - PER COMPOSITION
//
// Cancelled work orders are excluded from base identification.
// The current work order is NOT excluded from base identification.
// Its own assigned quantity IS excluded from used quantity while editing.
// -----------------------------------------------------------------------------

type BaseRow = {
    rowId: number;
    baseOrderType: string;
    inventory: RawYarnRow[];
};

type JobContext = {
    baseOrderType: string | null;
    baseRows: BaseRow[];
};

const NO_JOB_CONTEXT: JobContext = {
    baseOrderType: null,
    baseRows: [],
};

type QtyBucket = {
    piNo: string;
    lotNo: string;
    yarnCount: string;
    yarnComposition: string;
    qty: number;
};

// Splits "used" quantities over the base buckets of one row without ever using
// more than a bucket holds:
//  1. exact PI + lot + count match first;
//  2. whatever is left (e.g. the used line has no PI) goes to buckets with the
//     same lot + count, so available quantity is never overstated.
const allocateUsage = (
    buckets: Map<string, QtyBucket>,
    used: Map<string, number>
): Map<string, number> => {
    const allocated = new Map<string, number>();
    const leftovers: { key: string; qty: number }[] = [];

    const remaining = (key: string) =>
        (buckets.get(key)?.qty ?? 0) - (allocated.get(key) ?? 0);

    for (const [key, qty] of used) {
        if (qty <= 0) continue;

        if (buckets.has(key)) {
            const take = Math.min(qty, Math.max(remaining(key), 0));

            allocated.set(key, (allocated.get(key) ?? 0) + take);

            if (qty - take > EPSILON) {
                leftovers.push({ key, qty: qty - take });
            }
        } else {
            leftovers.push({ key, qty });
        }
    }

    const sortedKeys = Array.from(buckets.keys()).sort();

    for (const item of leftovers) {
        let left = item.qty;

        let lotCount: string;

        try {
            const parsed = JSON.parse(item.key) as string[];
            lotCount = JSON.stringify([parsed[1], parsed[2]]);
        } catch {
            continue;
        }

        for (const key of sortedKeys) {
            if (left <= EPSILON) break;

            const bucket = buckets.get(key)!;

            if (lotCountKey(bucket) !== lotCount) continue;

            const take = Math.min(left, Math.max(remaining(key), 0));

            if (take <= 0) continue;

            allocated.set(key, (allocated.get(key) ?? 0) + take);
            left -= take;
        }
    }

    return allocated;
};

const getJobContext = async (
    jobNo: string,
    orderType: string,
    excludeWorkOrderId: number | null,
    lookup: PiLookup
): Promise<JobContext> => {
    const types = Array.from(
        new Set([
            ...BASE_ORDER_TYPES,
            orderType,
        ])
    );

    const comps = await prisma.composition.findMany({
        where: {
            workOrder: {
                jobNo,
                orderType: {
                    in: types,
                },
                ...cancelFilter(),
            },
        },
        select: {
            ...COMP_LINE_SELECT,
            status: true,
            workOrderId: true,
            workOrder: {
                select: {
                    id: true,
                    orderType: true,
                    createdAt: true,
                },
            },
        },
    });

    // Keep the editing work order in this query.
    // Cancelled work orders are already excluded by cancelFilter().
    const jobBaseType = findBaseOrderType(
        comps as unknown as JobComp[]
    );

    if (!jobBaseType) return NO_JOB_CONTEXT;

    const firstBase = new Map<
        number,
        {
            type: string;
            time: number;
            id: number;
        }
    >();

    for (const c of comps) {
        const wo = c.workOrder;
        const rowId = rowIdOf(c);

        if (
            rowId === null ||
            !BASE_ORDER_TYPES.includes(wo.orderType)
        ) {
            continue;
        }

        const time = new Date(wo.createdAt).getTime();
        const current = firstBase.get(rowId);

        if (
            !current ||
            time < current.time ||
            (time === current.time && wo.id < current.id)
        ) {
            firstBase.set(rowId, {
                type: wo.orderType,
                time,
                id: wo.id,
            });
        }
    }

    const rowBaseType = new Map<number, string>();

    for (const [rowId, base] of firstBase) {
        if (base.type !== orderType) {
            rowBaseType.set(rowId, base.type);
        }
    }

    if (rowBaseType.size === 0) {
        return {
            baseOrderType: jobBaseType,
            baseRows: [],
        };
    }

    const baseByRow = new Map<
        number,
        Map<string, QtyBucket>
    >();

    const usedByRow = new Map<
        number,
        Map<string, number>
    >();

    for (const c of comps) {
        const type = c.workOrder.orderType;

        for (const originalLine of toLines(c)) {
            if (originalLine.rowId === null) continue;

            const rowId = originalLine.rowId;
            const baseType = rowBaseType.get(rowId);

            if (!baseType) continue;

            // Resolve PI before matching inventory buckets.
            const line: Line = {
                ...originalLine,
                piNo: resolvePi(
                    originalLine.piNo,
                    originalLine.lotNo,
                    originalLine.yarnCount,
                    lookup
                ),
                yarnComposition: resolveYarnComposition(
                    originalLine.yarnComposition,
                    originalLine.lotNo,
                    originalLine.yarnCount,
                    lookup
                ),
            };

            const key = bucketKey(line);

            // Base quantity comes from this composition's active base order.
            if (type === baseType) {
                const rowMap =
                    baseByRow.get(rowId) ??
                    new Map<string, QtyBucket>();

                const bucket = rowMap.get(key) ?? {
                    piNo: line.piNo,
                    lotNo: line.lotNo,
                    yarnCount: line.yarnCount,
                    yarnComposition: line.yarnComposition,
                    qty: 0,
                };

                bucket.qty += line.qty;

                if (!bucket.yarnComposition) {
                    bucket.yarnComposition = line.yarnComposition;
                }

                rowMap.set(key, bucket);
                baseByRow.set(rowId, rowMap);
            }

            // Only active ASSIGNED work orders consume the target order's
            // available base quantity.
            if (
                type === orderType &&
                c.status === ASSIGNED_STATUS &&
                !(
                    excludeWorkOrderId !== null &&
                    c.workOrderId === excludeWorkOrderId
                )
            ) {
                const rowMap =
                    usedByRow.get(rowId) ??
                    new Map<string, number>();

                rowMap.set(
                    key,
                    (rowMap.get(key) ?? 0) + line.qty
                );

                usedByRow.set(rowId, rowMap);
            }
        }
    }

    const baseRows: BaseRow[] = Array.from(
        rowBaseType.entries()
    )
        .sort(([a], [b]) => a - b)
        .map(([rowId, baseOrderType]) => {
            const buckets =
                baseByRow.get(rowId) ??
                new Map<string, QtyBucket>();

            const allocated = allocateUsage(
                buckets,
                usedByRow.get(rowId) ??
                    new Map<string, number>()
            );

            const inventory: RawYarnRow[] = Array.from(
                buckets.entries()
            )
                .map(([key, bucket]) => {
                    const usedQty = allocated.get(key) ?? 0;

                    return {
                        piNo: bucket.piNo,
                        lotNo: bucket.lotNo,
                        yarnCount: bucket.yarnCount,
                        yarnComposition: bucket.yarnComposition,
                        physicalQuantity: round3(bucket.qty),
                        assignedQuantity: round3(
                            Math.min(usedQty, bucket.qty)
                        ),
                        totalQuantity: round3(
                            Math.max(bucket.qty - usedQty, 0)
                        ),
                    };
                })
                .filter(
                    (row) => row.totalQuantity > EPSILON
                )
                .sort(
                    (a, b) =>
                        a.lotNo.localeCompare(b.lotNo) ||
                        a.yarnCount.localeCompare(b.yarnCount) ||
                        a.piNo.localeCompare(b.piNo)
                );

            return {
                rowId,
                baseOrderType,
                inventory,
            };
        });

    return {
        baseOrderType: jobBaseType,
        baseRows,
    };
};

// -----------------------------------------------------------------------------
// 6. INVENTORY MERGE / PI RESOLUTION
// -----------------------------------------------------------------------------

const mergeInventory = (
    list: RawYarnRow[],
    lookup: PiLookup
): RawYarnRow[] => {
    const merged = new Map<string, RawYarnRow>();

    for (const row of list) {
        const piNo = resolvePi(
            row.piNo,
            row.lotNo,
            row.yarnCount,
            lookup
        );

        const yarnComposition = resolveYarnComposition(
            row.yarnComposition,
            row.lotNo,
            row.yarnCount,
            lookup
        );

        const key = JSON.stringify([
            norm(piNo),
            norm(row.lotNo),
            norm(row.yarnCount),
        ]);

        const current = merged.get(key);

        if (current) {
            current.physicalQuantity = round3(
                current.physicalQuantity + row.physicalQuantity
            );

            current.assignedQuantity = round3(
                current.assignedQuantity + row.assignedQuantity
            );

            current.totalQuantity = round3(
                current.totalQuantity + row.totalQuantity
            );

            if (!current.yarnComposition) {
                current.yarnComposition = yarnComposition;
            }
        } else {
            merged.set(key, {
                ...row,
                piNo,
                yarnComposition,
            });
        }
    }

    return Array.from(merged.values());
};

const withResolvedPi = (
    context: JobContext,
    lookup: PiLookup
): JobContext => ({
    ...context,
    baseRows: context.baseRows.map((row) => ({
        ...row,
        inventory: mergeInventory(
            row.inventory,
            lookup
        ),
    })),
});

const buildPrefill = (
    baseRows: BaseRow[]
): Prefill => {
    const rows: PrefillRow[] = baseRows
        .filter((row) => row.inventory.length > 0)
        .map((row) => ({
            styleRequirementRowId: row.rowId,
            sourceOrderType: row.baseOrderType,
            lines: row.inventory
                .map((item) => ({
                    lotNo: item.lotNo,
                    yarnCount: item.yarnCount,
                    yarnComposition: item.yarnComposition,
                    piNo: item.piNo,
                    qty: item.totalQuantity,
                }))
                .sort((a, b) => b.qty - a.qty),
        }));

    return rows.length > 0
        ? {
              sourceOrderType:
                  rows[0]!.sourceOrderType ?? null,
              rows,
          }
        : EMPTY_PREFILL;
};

// -----------------------------------------------------------------------------
// 7. CONTROLLER
// GET /api/lots-work-orders/:orderType?jobNo=...&excludeWorkOrderId=...
// -----------------------------------------------------------------------------

export const getLotsAndYarnCounts = async (
    req: Request,
    res: Response
) => {
    try {
        const orderType = clean(
            req.params.orderType ?? req.query.orderType
        );

        const jobNo = clean(req.query.jobNo);

        if (!VALID_ORDER_TYPES.includes(orderType)) {
            return res.status(400).json({
                success: false,
                message: `Invalid order type. Use one of: ${VALID_ORDER_TYPES.join(", ")}`,
            });
        }

        const usesRawYarn =
            orderType === ORDER_TYPES.KNITTING ||
            orderType === ORDER_TYPES.YARN_DYEING;

        if (
            orderType !== ORDER_TYPES.YARN_DYEING &&
            !jobNo
        ) {
            return res.status(400).json({
                success: false,
                message: "jobNo is required for this order type",
            });
        }

        const excludeParam = Number(
            req.query.excludeWorkOrderId
        );

        const excludeWorkOrderId =
            Number.isInteger(excludeParam) &&
            excludeParam > 0
                ? excludeParam
                : null;

        const lookup = await getPiLookup();

        const rawContext = jobNo
            ? await getJobContext(
                  jobNo,
                  orderType,
                  excludeWorkOrderId,
                  lookup
              )
            : NO_JOB_CONTEXT;

        const context = withResolvedPi(
            rawContext,
            lookup
        );

        const prefill = buildPrefill(
            context.baseRows
        );

        const wantsYdLots =
            Boolean(jobNo) &&
            orderType !== ORDER_TYPES.YARN_DYEING;

        const [
            raw,
            ydLots,
            ydBatchResult,
            jobLots,
        ] = await Promise.all([
            getRawYarnInventory(excludeWorkOrderId, lookup),

            wantsYdLots
                ? getYarnDyeingLots(
                      jobNo,
                      orderType,
                      excludeWorkOrderId,
                      lookup
                  )
                : Promise.resolve<YdLot[]>([]),

            wantsYdLots
                ? getYdFinishBatches(
                      jobNo,
                      lookup
                  )
                : Promise.resolve<{
                      data: YdBatch[];
                      warnings: Warning[];
                  }>({
                      data: [],
                      warnings: [],
                  }),

            !usesRawYarn && jobNo
                ? getJobLots(jobNo, lookup)
                : Promise.resolve<JobLot[]>([]),
        ]);

        return res.status(200).json({
            success: true,
            orderType,
            jobNo: jobNo || null,

            baseOrderType: context.baseOrderType,

            baseRows: context.baseRows.map((row) => ({
                styleRequirementRowId: row.rowId,
                baseOrderType: row.baseOrderType,
                lots: row.inventory,
            })),

            count: raw.data.length,
            data: raw.data,

            // Booked lots from yarnColorBooking.
            ydLots,

            // Actual Finish Received batch numbers from deliveries.
            ydBatches: ydBatchResult.data,

            jobLots,
            prefill,

            warnings: [
                ...raw.warnings,
                ...ydBatchResult.warnings,
            ],
        });
    } catch (error) {
        console.error(
            "Failed to fetch lots and yarn counts:",
            error
        );

        return res.status(500).json({
            success: false,
            message: "Failed to fetch lots and yarn counts",
        });
    }
};