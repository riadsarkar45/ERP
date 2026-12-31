import type { Request, Response } from "express";
import prisma from "../../database/prismaClient/prisma";
import { getRedisCached } from "../../utils/redisReadCache";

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

// -----------------------------------------------------------------------------
// STOCK CALCULATION (same as stock.status.ts - change both together)
// -----------------------------------------------------------------------------

const buildStockTable = (() => {

const MOVEMENT_TYPES = {
  IN: "Received From Spinning",
  OUT: "Return To Spinning",
} as const;

const DELIVERY_TYPES = {
  YARN_DELIVERY: "Yarn Delivery",
  YARN_RETURN: "Yarn Return",
  YARN_DELIVERY_FOR_YD: "Yarn Delivery For Yarn Dye",
  YARN_RETURN_FROM_YD: "Yarn Return From Yarn Dye",
} as const;

// Only these work order types can assign yarn (same as the lots controller).
const WORK_ORDER_TYPES = {
  KNITTING: "knittingOrder",
  YARN_DYEING: "yarnDyeingOrder",
} as const;

const ASSIGNED_STATUS = "ASSIGNED";


const round2 = (value: number): number =>
  Math.round((value + Number.EPSILON) * 100) / 100;

const normalize = (value?: string | null): string =>
  (value ?? "").trim().toUpperCase();

const clean = (value?: string | null): string =>
  !value || !value.trim() || normalize(value) === "NULL" ? "" : value.trim();

const makeKey = (
  piNo: string,
  lotNo: string,
  yarnCount: string,
  batchNo = ""
): string =>
  JSON.stringify([normalize(piNo), normalize(lotNo), normalize(yarnCount), normalize(batchNo)]);

const toDateString = (date: Date): string => date.toISOString().slice(0, 10);

// Calendar date in Bangladesh (UTC+6)
const toDhakaDateString = (date: Date): string =>
  toDateString(new Date(date.getTime() + 6 * 60 * 60 * 1000));

// Safe number conversion (null, strings, Decimal)
const num = (value: unknown): number => {
  if (value === null || value === undefined) return 0;
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
};

// normalize() returns UPPERCASE text, so comparisons must use these normalized
// copies of the constants.
const N_MOVEMENT = {
  IN: normalize(MOVEMENT_TYPES.IN),
  OUT: normalize(MOVEMENT_TYPES.OUT),
};

const N_DELIVERY = {
  YARN_DELIVERY: normalize(DELIVERY_TYPES.YARN_DELIVERY),
  YARN_RETURN: normalize(DELIVERY_TYPES.YARN_RETURN),
  YARN_DELIVERY_FOR_YD: normalize(DELIVERY_TYPES.YARN_DELIVERY_FOR_YD),
  YARN_RETURN_FROM_YD: normalize(DELIVERY_TYPES.YARN_RETURN_FROM_YD),
};

const N_ASSIGNED = normalize(ASSIGNED_STATUS);

// --------------------------------------------------
// TYPES
// --------------------------------------------------

type DeliveryHistoryEntry = {
  date: string; // Bangladesh date, YYYY-MM-DD
  type: string;
  qty: number;
};

type YarnStockRow = {
  date: string;
  supplierName: string;
  piNo: string;
  lcNo: string;
  yarnCount: string;
  composition: string;
  lot: string;
  batchNo: string;
  received: number;
  returnSpinning: number;
  assignQty: number;
  assignBalance: number;
  openingStock: number;
  deliveryKnitting: number;
  deliveredOnOpen: number; // delivered against counted (open) orders only
  returnFromKnitting: number;
  deliveryForYd: number;
  returnFromYd: number;
  physicalBalance: null;
  deliveryHistory: DeliveryHistoryEntry[];
};

type PiMetadata = {
  piNo: string;
  lcNo: string;
  supplierName: string;
  items: { yarnCount: string; composition: string }[];
};

type AssignmentLine = {
  piNo: string;
  lotNo: string;
  yarnCount: string;
  qty: number;
};

type AssignmentResult = {
  lines: AssignmentLine[];
  countedCompositions: number;
  countedIds: number[]; // compositions that make up the open assigned qty
  recentQty: number; // qty from work orders created since the stock start
};


// Fixed baseline: 11 December 2026, 3:30 PM Bangladesh time (UTC+6).
// 3:30 PM Asia/Dhaka is 09:30 UTC. All stock movement and delivery
// queries use this exact timestamp as their inclusive lower boundary.
const getStockStartDate = async (): Promise<Date> => {
  return new Date("2026-12-11");
};

// End of today's date in Bangladesh, so a delivery dated today is always
// counted, whatever time was saved with it.
const getStockAsOfDate = (): Date => {
  const date = new Date(Date.now() + 6 * 60 * 60 * 1000);
  date.setUTCHours(23, 59, 59, 999);
  return date;
};


const lotCountKeyOf = (l: { lotNo: string; yarnCount: string }): string =>
  JSON.stringify([normalize(l.lotNo), normalize(l.yarnCount)]);

const computeAssignmentsUncached = async (
  excludeWorkOrderId: number | null = null
): Promise<AssignmentResult> => {
  const compositions = await prisma.composition.findMany({
    where: {
      workOrder: {
        isCancelled: false,
        OR: [
          { orderType: { equals: WORK_ORDER_TYPES.KNITTING, mode: "insensitive" } },
          { orderType: { equals: WORK_ORDER_TYPES.YARN_DYEING, mode: "insensitive" } },
        ],
      },
    },
    select: {
      id: true,
      status: true,
      piId: true,
      lotNo: true,
      yarnCount: true,
      workOrderQty: true,
      styleRequirementRowId: true,
      workOrder: { select: { id: true, jobNo: true, orderType: true, createdAt: true } },
      yarnColors: { select: { piId: true, lotNo: true, yarnCount: true, qty: true } },
    },
  });

  type Comp = (typeof compositions)[number];

  const toLines = (comp: Comp): AssignmentLine[] => {
    const compPi = clean(comp.piId);
    const compCount = clean(comp.yarnCount);
    const colorsCarryQty = comp.yarnColors.some((c) => num(c.qty) > 0);

    const lines: AssignmentLine[] = [];
    const push = (pi: string, lot: unknown, count: string, qty: unknown) => {
      const lotNo = clean(lot as string | null);
      if (!lotNo) return;
      const q = num(qty);
      lines.push({ piNo: pi, lotNo, yarnCount: count, qty: q > 0 ? q : 0 });
    };

    // The composition's own lot (qty 0 when the colors carry the quantity)
    push(compPi, comp.lotNo, compCount, colorsCarryQty ? 0 : comp.workOrderQty);

    for (const color of comp.yarnColors) {
      push(clean(color.piId) || compPi, color.lotNo, clean(color.yarnCount) || compCount, color.qty);
    }

    return lines;
  };

  // Group by job + style row (work order itself when there is no style row)
  const groups = new Map<string, Comp[]>();
  for (const c of compositions) {
    const rowId = c.styleRequirementRowId;
    const key = JSON.stringify([
      normalize(c.workOrder.jobNo),
      rowId === null || rowId === undefined ? `wo:${c.workOrder.id}` : rowId,
    ]);
    const list = groups.get(key) ?? [];
    list.push(c);
    groups.set(key, list);
  }

  const lines: AssignmentLine[] = [];
  const counted = new Set<number>();
  const startDate = await getStockStartDate();
  let recentQty = 0;

  for (const group of groups.values()) {
    // Base type = earliest created (ties: lowest id)
    let best: { type: string; time: number; id: number } | null = null;
    for (const c of group) {
      const time = c.workOrder.createdAt.getTime();
      if (!best || time < best.time || (time === best.time && c.workOrder.id < best.id)) {
        best = { type: normalize(c.workOrder.orderType), time, id: c.workOrder.id };
      }
    }
    if (!best) continue;
    const baseType = best.type;

    const baseKeys = new Set<string>();
    for (const c of group) {
      if (normalize(c.workOrder.orderType) !== baseType) continue;
      for (const line of toLines(c)) baseKeys.add(lotCountKeyOf(line));
    }

    for (const c of group) {
      if (normalize(c.status) !== N_ASSIGNED) continue;
      // The order being edited does not reserve stock against itself
      if (c.workOrder.id === excludeWorkOrderId) continue;

      const isBase = normalize(c.workOrder.orderType) === baseType;

      for (const line of toLines(c)) {
        if (line.qty <= 0) continue;
        if (isBase || !baseKeys.has(lotCountKeyOf(line))) {
          lines.push(line);
          counted.add(c.id);
          if (c.workOrder.createdAt >= startDate) recentQty += line.qty;
        }
      }
    }
  }

  return { lines, countedCompositions: counted.size, countedIds: Array.from(counted), recentQty };
};

const computeAssignments = (excludeWorkOrderId: number | null = null): Promise<AssignmentResult> =>
  excludeWorkOrderId
    ? computeAssignmentsUncached(excludeWorkOrderId)
    : getRedisCached("yarn-stock:assignments:v3", () => computeAssignmentsUncached(), 5);

// Stock table calculation
//
// Every spinning movement and every yarn delivery is included, so the sum of
// calculatedPhysicalBalance equals the "Total Physical Stock" card.
// Records whose PI / lot / yarn count could not be resolved are NOT dropped:
// they appear as rows flagged `unresolved: true`.
//
// assignQty in each row is assigned qty minus delivered qty (per lot, never below 0).
// deliveryHistory lists date-wise qty per spinning movement type and delivery type.

// Also used by the lots controller, so work orders show the same stock
const buildStockTable = async (excludeWorkOrderId: number | null = null) => {
  const stockStartDate = await getStockStartDate();
  // Match the summary endpoint: future-dated deliveries are not deducted yet.
  const stockAsOfDate = getStockAsOfDate();
  const deliveryDateRange = {
    ...(stockStartDate ? { gte: stockStartDate } : {}),
    lte: stockAsOfDate,
  };

  // Fetch all necessary data in parallel
  const [movements, assignment, deliveries] = await Promise.all([
    getRedisCached("yarn-stock:table:spinning-movements", () => prisma.spinningYarnMovement.findMany({
      where: { movementDate: { gte: stockStartDate, lte: stockAsOfDate } },
      select: {
        movementType: true,
        movementDate: true,
        movementQty: true,
        lotNo: true,
        yarnCount: true,
        yarnPoItems: {
          select: {
            composition: true,
            yarnCount: true,
            yarnPo: { select: { piNo: true, lcNo: true, supplierName: true } },
          },
        },
      },
      orderBy: { movementDate: "asc" },
    }), 5),
    computeAssignments(excludeWorkOrderId),
    prisma.deliveries.findMany({
      where: {
        deliveryDate: deliveryDateRange,
        OR: [
          { deliveryType: { equals: DELIVERY_TYPES.YARN_DELIVERY, mode: "insensitive" } },
          { deliveryType: { equals: DELIVERY_TYPES.YARN_RETURN, mode: "insensitive" } },
          { deliveryType: { equals: DELIVERY_TYPES.YARN_DELIVERY_FOR_YD, mode: "insensitive" } },
          { deliveryType: { equals: DELIVERY_TYPES.YARN_RETURN_FROM_YD, mode: "insensitive" } },
        ],
      },
      select: {
        id: true,
        yarnId: true,
        yarnCompId: true,
        piId: true,
        lotNo: true,
        yarnCount: true,
        batchNo: true,
        deliveryQty: true,
        deliveryType: true,
        deliveryDate: true,
        composition: {
          select: {
            piId: true,
            lotNo: true,
            yarnCount: true,
            yarnColors: { select: { lotNo: true, yarnCount: true, piId: true } },
          },
        },
      },
    }),
  ]);

  // Redis JSON serialization turns Date values into ISO strings.
  for (const movement of movements) {
    (movement as any).movementDate = new Date((movement as any).movementDate);
  }
  for (const delivery of deliveries) {
    (delivery as any).deliveryDate = new Date((delivery as any).deliveryDate);
  }


  const isYarnDye = (deliveryType: string): boolean => {
    const type = normalize(deliveryType);
    return type === N_DELIVERY.YARN_DELIVERY_FOR_YD || type === N_DELIVERY.YARN_RETURN_FROM_YD;
  };

  const ydYarnIds = deliveries.filter((d) => isYarnDye(d.deliveryType)).map((d) => d.yarnId);

  const colorBookings = ydYarnIds.length
    ? await prisma.yarnColorBooking.findMany({
      where: { id: { in: ydYarnIds } },
      select: { id: true, lotNo: true, piId: true, yarnCount: true },
    })
    : [];
  const bookingById = new Map(colorBookings.map((b) => [b.id, b]));

  // Yarn count of a spinning movement: its own value, else the PO item's count
  const movementCount = (m: (typeof movements)[number]): string =>
    clean(m.yarnCount) || clean(m.yarnPoItems?.yarnCount);


  const lotIndex = new Map<string, Map<string, { piNo: string; yarnCount: string }>>();
  const registerCombo = (piNo: string, lotNo: string, yarnCount: string) => {
    if (!lotNo) return;
    const lotKey = normalize(lotNo);
    let combos = lotIndex.get(lotKey);
    if (!combos) {
      combos = new Map();
      lotIndex.set(lotKey, combos);
    }
    combos.set(JSON.stringify([normalize(piNo), normalize(yarnCount)]), { piNo, yarnCount });
  };

  const resolveFromIndex = (lotNo: string, piNo: string, yarnCount: string) => {
    const combos = lotIndex.get(normalize(lotNo));
    if (!combos) return null;
    const candidates = Array.from(combos.values()).filter(
      (c) =>
        (!piNo || normalize(c.piNo) === normalize(piNo)) &&
        (!yarnCount || normalize(c.yarnCount) === normalize(yarnCount))
    );
    return candidates.length === 1 ? candidates[0]! : null;
  };

  movements.forEach((m) => registerCombo(clean(m.yarnPoItems?.yarnPo?.piNo), clean(m.lotNo), movementCount(m)));


  const assignedByKey = new Map<string, AssignmentLine>();
  for (const line of assignment.lines) {
    let piNo = line.piNo;
    let yarnCount = line.yarnCount;

    if (!piNo || !yarnCount) {
      const hit = resolveFromIndex(line.lotNo, piNo, yarnCount);
      if (hit) {
        if (!piNo) piNo = hit.piNo;
        if (!yarnCount) yarnCount = hit.yarnCount;
      }
    }

    const key = makeKey(piNo, line.lotNo, yarnCount);
    const existing = assignedByKey.get(key);
    if (existing) existing.qty += line.qty;
    else assignedByKey.set(key, { piNo, lotNo: line.lotNo, yarnCount, qty: line.qty });
  }

  assignedByKey.forEach((a) => {
    if (a.piNo && a.yarnCount) registerCombo(a.piNo, a.lotNo, a.yarnCount);
  });


  const resolvedDeliveries = deliveries.map((delivery) => {
    const comp = delivery.composition;
    const booking = isYarnDye(delivery.deliveryType) ? bookingById.get(delivery.yarnId) : undefined;

    // 1. Yarn color booking (yarn dye), then the delivery's own fields
    let piNo = clean(booking?.piId) || clean(delivery.piId);
    let lotNo = clean(booking?.lotNo) || clean(delivery.lotNo);
    let yarnCount = clean(booking?.yarnCount) || clean(delivery.yarnCount);
    const batchNo = clean(delivery.batchNo);

    // 2. Fallback to Composition
    if (!piNo) piNo = clean(comp?.piId);
    if (!lotNo) lotNo = clean(comp?.lotNo);
    if (!yarnCount) yarnCount = clean(comp?.yarnCount);

    // 3. Yarn Dyeing (composition may be generic, colors are specific)
    if (lotNo && comp?.yarnColors?.length) {
      const matches = comp.yarnColors.filter(
        (color) => normalize(color.lotNo) === normalize(lotNo) && (!piNo || normalize(color.piId) === normalize(piNo))
      );

      const distinctCounts = [...new Set(matches.map((c) => clean(c.yarnCount)).filter(Boolean))];
      if (!yarnCount && distinctCounts.length === 1) yarnCount = distinctCounts[0] ?? "";

      const distinctPis = [...new Set(matches.map((c) => clean(c.piId)).filter(Boolean))];
      if (!piNo && distinctPis.length === 1) piNo = distinctPis[0] ?? "";
    }

    // 4. Last resort: exactly one known combination for this lot
    if (lotNo && (!piNo || !yarnCount)) {
      const hit = resolveFromIndex(lotNo, piNo, yarnCount);
      if (hit) {
        if (!piNo) piNo = hit.piNo;
        if (!yarnCount) yarnCount = hit.yarnCount;
      }
    }

    return { delivery, lotNo, piNo, yarnCount, batchNo };
  });

  // Deliveries whose PI / lot / count could not be fully resolved.
  const ambiguousIds = resolvedDeliveries
    .filter((item) => !item.piNo || !item.lotNo || !item.yarnCount)
    .map((item) => item.delivery.id);


  const piNumbers = new Set<string>();
  movements.forEach((m) => {
    const pi = clean(m.yarnPoItems?.yarnPo?.piNo);
    if (pi) piNumbers.add(pi);
  });
  assignedByKey.forEach((a) => {
    if (a.piNo) piNumbers.add(a.piNo);
  });
  resolvedDeliveries.forEach((d) => {
    if (d.piNo) piNumbers.add(d.piNo);
  });

  const piMasters = piNumbers.size
    ? await getRedisCached("yarn-stock:table:pi-metadata:v2:" + Array.from(piNumbers).sort().join("|"), () => prisma.yarnPoModel.findMany({
      where: { piNo: { in: Array.from(piNumbers) } },
      select: {
        piNo: true,
        lcNo: true,
        supplierName: true,
        items: { select: { yarnCount: true, composition: true } },
      },
    }), 5)
    : [];

  const piMetadata = new Map<string, PiMetadata>();
  piMasters.forEach((pi) => {
    const previousItems = piMetadata.get(normalize(pi.piNo))?.items ?? [];
    piMetadata.set(normalize(pi.piNo), {
      items: [...previousItems, ...pi.items],
      piNo: pi.piNo,
      lcNo: clean(pi.lcNo),
      supplierName: clean(pi.supplierName),
    });
  });
  const rows = new Map<string, YarnStockRow>();

  const getRow = (piNo: string, lotNo: string, yarnCount: string, batchNo = ""): YarnStockRow => {
    const key = makeKey(piNo, lotNo, yarnCount, batchNo);
    let row = rows.get(key);
    if (!row) {
      const meta = piMetadata.get(normalize(piNo));
      row = {
        date: "",
        supplierName: meta?.supplierName ?? "",
        piNo: meta?.piNo ?? piNo,
        lcNo: meta?.lcNo ?? "",
        yarnCount,
        composition: "",
        lot: lotNo,
        batchNo,
        received: 0,
        returnSpinning: 0,
        assignQty: 0,
        assignBalance: 0,
        openingStock: 0,
        deliveryKnitting: 0,
        deliveredOnOpen: 0,
        returnFromKnitting: 0,
        deliveryForYd: 0,
        returnFromYd: 0,
        physicalBalance: null,
        deliveryHistory: [],
      };
      rows.set(key, row);
    }
    return row;
  };

  const updateDate = (row: YarnStockRow, date: Date) => {
    const formatted = toDhakaDateString(date);
    if (!row.date || formatted < row.date) row.date = formatted;
  };

  // Same Bangladesh date + same type is added together
  const addHistory = (row: YarnStockRow, date: Date, type: string, qty: number) => {
    const day = toDhakaDateString(date);
    const entry = row.deliveryHistory.find(
      (h) => h.date === day && normalize(h.type) === normalize(type)
    );
    if (entry) entry.qty = round2(entry.qty + qty);
    else row.deliveryHistory.push({ date: day, type: type.trim(), qty: round2(qty) });
  };

  // 1. Spinning Movements
  for (const m of movements) {
    const row = getRow(clean(m.yarnPoItems?.yarnPo?.piNo), clean(m.lotNo), movementCount(m));

    const type = normalize(m.movementType);
    if (type === N_MOVEMENT.IN) row.received += num(m.movementQty);
    else if (type === N_MOVEMENT.OUT) row.returnSpinning += num(m.movementQty);

    updateDate(row, m.movementDate);
    addHistory(row, m.movementDate, m.movementType, num(m.movementQty));
    if (!row.composition) row.composition = clean(m.yarnPoItems?.composition);
  }

  // 2. Assignments
  for (const a of assignedByKey.values()) {
    const row = getRow(a.piNo, a.lotNo, a.yarnCount);
    row.assignQty += a.qty;
  }

  // 3. Deliveries
  const openIds = new Set(assignment.countedIds);
  for (const item of resolvedDeliveries) {
    const { delivery, lotNo, piNo, yarnCount, batchNo } = item;
    const type = normalize(delivery.deliveryType);
    const qty = num(delivery.deliveryQty);

    // Yarn returned from dyeing goes into a batch-specific bucket
    const stockBatchNo = type === N_DELIVERY.YARN_RETURN_FROM_YD ? batchNo : "";

    // The base (no batch) row must always exist for the lot
    getRow(piNo, lotNo, yarnCount, "");
    const row = getRow(piNo, lotNo, yarnCount, stockBatchNo);

    if (type === N_DELIVERY.YARN_DELIVERY) row.deliveryKnitting += qty;
    else if (type === N_DELIVERY.YARN_RETURN) row.returnFromKnitting += qty;
    else if (type === N_DELIVERY.YARN_DELIVERY_FOR_YD) row.deliveryForYd += qty;
    else if (type === N_DELIVERY.YARN_RETURN_FROM_YD) row.returnFromYd += qty;

    // Deliveries of SERVED / other orders reduce physical stock only
    const isOut = type === N_DELIVERY.YARN_DELIVERY || type === N_DELIVERY.YARN_DELIVERY_FOR_YD;
    if (isOut && delivery.yarnCompId !== null && openIds.has(delivery.yarnCompId)) {
      row.deliveredOnOpen += qty;
    }

    addHistory(row, delivery.deliveryDate, delivery.deliveryType, qty);
    updateDate(row, delivery.deliveryDate);
  }

  // Rows without a spinning receipt have no composition yet: take it from the
  // yarn PO of the same PI (same yarn count, or the only composition on the PI).
  for (const row of rows.values()) {
    if (row.composition) continue;
    const items = piMetadata.get(normalize(row.piNo))?.items ?? [];
    const sameCount = items.filter((i) => normalize(i.yarnCount) === normalize(row.yarnCount));
    const names = [
      ...new Set((sameCount.length ? sameCount : items).map((i) => clean(i.composition)).filter(Boolean)),
    ];
    if (names.length === 1) row.composition = names[0]!;
  }

  // --------------------------------------------------
  // LOT-LEVEL TOTALS
  // --------------------------------------------------

  const lotTotals = new Map<
    string,
    {
      received: number;
      returnSpinning: number;
      assignQty: number;
      returnFromKnitting: number;
      returnFromYd: number;
      delivered: number; // knitting + YD deliveries across all batch rows of the lot
      deliveredOnOpen: number;
    }
  >();

  for (const row of rows.values()) {
    const key = makeKey(row.piNo, row.lot, row.yarnCount);
    let t = lotTotals.get(key);
    if (!t) {
      t = { received: 0, returnSpinning: 0, assignQty: 0, returnFromKnitting: 0, returnFromYd: 0, delivered: 0, deliveredOnOpen: 0 };
      lotTotals.set(key, t);
    }
    t.received += row.received;
    t.returnSpinning += row.returnSpinning;
    t.assignQty += row.assignQty;
    t.returnFromKnitting += row.returnFromKnitting;
    t.returnFromYd += row.returnFromYd;
    t.delivered += row.deliveryKnitting + row.deliveryForYd;
    t.deliveredOnOpen += row.deliveredOnOpen;
  }

  // --------------------------------------------------
  // FINAL RESPONSE
  // --------------------------------------------------

  let totalPhysical = 0;

  const data = Array.from(rows.values())
    .map((row) => {
      const received = round2(row.received);
      const returnSpinning = round2(row.returnSpinning);
      const deliveryKnitting = round2(row.deliveryKnitting);
      const returnFromKnitting = round2(row.returnFromKnitting);
      const deliveryForYd = round2(row.deliveryForYd);
      const returnFromYd = round2(row.returnFromYd);

      const totals = lotTotals.get(makeKey(row.piNo, row.lot, row.yarnCount));
      const isBaseRow = row.batchNo === "";

      const totalAssignedQty = round2(row.assignQty);

      // Not yet delivered (lot level, never below 0)
      const remainingAssignQty =
        isBaseRow && totals ? round2(Math.max(totals.assignQty - totals.deliveredOnOpen, 0)) : 0;

      // Assign Balance = lot's physical stock - assigned qty still to be delivered.
      // Delivery beyond the assigned qty therefore reduces the free stock too.
      const assignBalance =
        isBaseRow && totals
          ? round2(
            totals.received - totals.returnSpinning - totals.delivered +
            totals.returnFromKnitting + totals.returnFromYd - remainingAssignQty
          )
          : 0;

      const calculatedPhysicalBalance = round2(
        received - returnSpinning - deliveryKnitting - deliveryForYd + returnFromKnitting + returnFromYd
      );
      totalPhysical += calculatedPhysicalBalance;

      return {
        ...row,
        received,
        returnSpinning,
        assignQty: remainingAssignQty, // assigned - delivered, per lot
        remainingAssignQty, // assigned - delivered
        totalAssignedQty, // original assigned qty
        openingStock: 0,
        assignBalance,
        deliveryKnitting,
        returnFromKnitting,
        deliveryForYd,
        returnFromYd,
        calculatedPhysicalBalance,
        noSpinningRecord: received === 0 && returnSpinning === 0,
        unresolved: !row.piNo || !row.lot || !row.yarnCount,
        deliveryHistory: [...row.deliveryHistory].sort((a, b) => a.date.localeCompare(b.date)),
      };
    })
    .sort(
      (a, b) =>
        a.date.localeCompare(b.date) ||
        a.piNo.localeCompare(b.piNo) ||
        a.lot.localeCompare(b.lot) ||
        a.yarnCount.localeCompare(b.yarnCount) ||
        a.batchNo.localeCompare(b.batchNo)
    );

  return {
    success: true,
    total: data.length,
    data,
    lotPhysicalBalances: [],
    ambiguousDeliveryIds: ambiguousIds.length > 0 ? ambiguousIds : undefined,
    summary: {
      totalPhysicalBalance: round2(totalPhysical),
      unresolvedRows: data.filter((r) => r.unresolved).length,
    },
  };
};

return buildStockTable;
})();

// -----------------------------------------------------------------------------
// 1. RAW YARN INVENTORY
//
// totalQuantity = "Raw Yarn Stock" of the stock table.
// -----------------------------------------------------------------------------

const getRawYarnInventory = async (
    excludeWorkOrderId: number | null
): Promise<{
    data: RawYarnRow[];
    warnings: Warning[];
}> => {
    const { data: rows } = await buildStockTable(excludeWorkOrderId);

    // Available = "Raw Yarn Stock" column of the stock table.
    // Qty assigned to other work orders but not yet delivered is NOT deducted.
    const data: RawYarnRow[] = rows
        .filter((r) => r.batchNo === "" && r.calculatedPhysicalBalance > EPSILON)
        .map((r) => ({
            piNo: r.piNo,
            lotNo: r.lot,
            yarnCount: r.yarnCount,
            yarnComposition: r.composition,
            physicalQuantity: round3(r.calculatedPhysicalBalance),
            assignedQuantity: 0,
            totalQuantity: round3(r.calculatedPhysicalBalance),
        }))
        .sort(
            (a, b) =>
                a.lotNo.localeCompare(b.lotNo) ||
                a.yarnCount.localeCompare(b.yarnCount) ||
                a.piNo.localeCompare(b.piNo)
        );

    return {
        data,
        warnings: [],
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
            getRawYarnInventory(excludeWorkOrderId),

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