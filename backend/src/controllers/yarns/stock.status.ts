import type { Request, Response } from "express";
import prisma from "../../database/prismaClient/prisma";
import { getRedisCached } from "../../utils/redisReadCache";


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

// --------------------------------------------------
// HELPERS
// --------------------------------------------------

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

// --------------------------------------------------
// HELPER: Get Stock Start Date
// --------------------------------------------------

// Fixed baseline: 11 December 2026, 3:30 PM Bangladesh time (UTC+6).
// 3:30 PM Asia/Dhaka is 09:30 UTC. All stock movement and delivery
// queries use this exact timestamp as their inclusive lower boundary.
const getStockStartDate = async (): Promise<Date> => {
  return new Date("2026-12-11T03:30:00.000Z");
};

// End of today's date in Bangladesh, so a delivery dated today is always
// counted, whatever time was saved with it.
const getStockAsOfDate = (): Date => {
  const date = new Date(Date.now() + 6 * 60 * 60 * 1000);
  date.setUTCHours(23, 59, 59, 999);
  return date;
};

// --------------------------------------------------
// HELPER: Assigned yarn (single source of truth for BOTH endpoints).
// Uses the same rules as the lots / work order controller:
//  1. Only knittingOrder and yarnDyeingOrder count (aop / dyeing never do).
//  2. Cancelled work orders and compositions that are not ASSIGNED are ignored.
//  3. Per job + style row, the EARLIEST knitting / yarn dyeing order decides the
//     base type. Base type lines always count; a line of the other type counts
//     only when its lot + yarn count is NOT already in the base order.
//  4. A composition counts once: yarn color qty when colors carry qty,
//     otherwise workOrderQty (never both).
// --------------------------------------------------

const lotCountKeyOf = (l: { lotNo: string; yarnCount: string }): string =>
  JSON.stringify([normalize(l.lotNo), normalize(l.yarnCount)]);

const computeAssignmentsUncached = async (): Promise<AssignmentResult> => {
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

const computeAssignments = (): Promise<AssignmentResult> =>
  getRedisCached("yarn-stock:assignments:v3", computeAssignmentsUncached, 5);

// --------------------------------------------------
// ENDPOINT: Stock Status Summary
// --------------------------------------------------

export const stockStatus = async (req: Request, res: Response) => {
  try {
    const stockStartDate = await getStockStartDate();
    // Only deliveries whose deliveryDate has arrived can affect physical stock.
    const stockAsOfDate = getStockAsOfDate();
    const deliveryDateRange = {
      ...(stockStartDate ? { gte: stockStartDate } : {}),
      lte: stockAsOfDate,
    };

    const [assignment, assignedCompDeliveries, spinningGroups, deliveryGroups] = await Promise.all([
      computeAssignments(),
      prisma.composition.findMany({
        where: { status: ASSIGNED_STATUS, workOrder: { isCancelled: false } },
        select: {
          deliveries: {
            where: { deliveryDate: deliveryDateRange },
            select: { deliveryQty: true, deliveryType: true },
          },
        },
      }),
      getRedisCached("yarn-stock:summary:spinning-groups", () => prisma.spinningYarnMovement.groupBy({
        by: ["movementType"],
        where: { movementDate: { gte: stockStartDate, lte: stockAsOfDate } },
        _sum: { movementQty: true },
        _count: { _all: true },
      }), 5),
      prisma.deliveries.groupBy({
        by: ["deliveryType"],
        where: { deliveryDate: deliveryDateRange },
        _sum: { deliveryQty: true },
      }),
    ]);

    // 1. Assigned Qty (same rules as the table)
    const assignedQty = assignment.lines.reduce((sum, l) => sum + l.qty, 0);

    const yarnDeliveryTypes = [N_DELIVERY.YARN_DELIVERY, N_DELIVERY.YARN_DELIVERY_FOR_YD];
    let deliveredAgainstAssignment = 0;
    for (const comp of assignedCompDeliveries) {
      for (const d of comp.deliveries) {
        if (yarnDeliveryTypes.includes(normalize(d.deliveryType))) {
          deliveredAgainstAssignment += num(d.deliveryQty);
        }
      }
    }

    // Card value: assigned - delivered, only for work orders created since the start
    const recentDelivered = await prisma.deliveries.aggregate({
      where: {
        deliveryDate: deliveryDateRange,
        OR: [
          { deliveryType: { equals: DELIVERY_TYPES.YARN_DELIVERY, mode: "insensitive" } },
          { deliveryType: { equals: DELIVERY_TYPES.YARN_DELIVERY_FOR_YD, mode: "insensitive" } },
        ],
        yarnCompId: { in: assignment.countedIds },
        composition: { workOrder: { createdAt: { gte: stockStartDate } } },
      },
      _sum: { deliveryQty: true },
    });
    const cardAssignQty = Math.max(assignment.recentQty - num(recentDelivered._sum.deliveryQty), 0);

    // 2. Spinning Movement
    const spinSum = (type: string): number =>
      spinningGroups
        .filter((g) => normalize(g.movementType) === type)
        .reduce((sum, g) => sum + num(g._sum.movementQty), 0);

    const spinningReceived = spinSum(N_MOVEMENT.IN);
    const spinningReturned = spinSum(N_MOVEMENT.OUT);
    const spinningReceivedCount = spinningGroups
      .filter((g) => normalize(g.movementType) === N_MOVEMENT.IN)
      .reduce((sum, g) => sum + g._count._all, 0);

    // 3. Knitting/YD Movement
    const sumOf = (type: string): number =>
      deliveryGroups
        .filter((g) => normalize(g.deliveryType) === type)
        .reduce((sum, g) => sum + num(g._sum.deliveryQty), 0);

    const stockYarnDelivered = sumOf(N_DELIVERY.YARN_DELIVERY);
    const stockYarnReturned = sumOf(N_DELIVERY.YARN_RETURN);
    const stockYarnDyeDelivered = sumOf(N_DELIVERY.YARN_DELIVERY_FOR_YD);
    const stockYarnDyeReturned = sumOf(N_DELIVERY.YARN_RETURN_FROM_YD);

    // 4. Calculations
    const totalStock = spinningReceived - spinningReturned - stockYarnDelivered - stockYarnDyeDelivered + stockYarnReturned + stockYarnDyeReturned;
    const { data: tableRows } = await buildStockTable();
    const assignBalance = tableRows.reduce((sum, row) => sum + row.assignBalance, 0);
    // assignBalance is the free stock; the rest of the physical stock is reserved
    const availableStock = Math.max(assignBalance, 0);
    const reservedQty = Number(totalStock) - availableStock;

    return res.status(200).json({
      success: true,
      data: {
        assignedStock: {
          totalQty: round2(cardAssignQty), // assigned - delivered since the start
          totalAssignedQty: round2(assignedQty), // original assigned qty
          deliveredQty: round2(deliveredAgainstAssignment),
          totalCount: assignment.countedCompositions,
        },
        assignBalance: { totalQty: round2(assignBalance) },
        reservedStock: { totalQty: round2(reservedQty), totalCount: assignment.countedCompositions },
        availableStock: { totalQty: round2(availableStock), totalCount: spinningReceivedCount },
        totalStock: { totalQty: round2(totalStock) },
        spinningMovement: {
          received: round2(spinningReceived),
          returned: round2(spinningReturned),
          netMovement: round2(spinningReceived - spinningReturned),
        },
        yarnMovement: {
          delivered: round2(stockYarnDelivered),
          returned: round2(stockYarnReturned),
          netMovement: round2(stockYarnReturned - stockYarnDelivered),
        },
        yarnDyeDelivery: { delivered: round2(stockYarnDyeDelivered) },
        yarnDyeReturn: {
          returned: round2(stockYarnDyeReturned),
          netMovement: round2(stockYarnDyeReturned - stockYarnDyeDelivered),
        },
        stockStartDate: stockStartDate ? toDateString(stockStartDate) : null,
        enteredStock: { totalQty: round2(spinningReceived - spinningReturned), totalCount: spinningReceivedCount },
        reconciliation: {
          deliveredAgainstAssignment: round2(deliveredAgainstAssignment),
          overDeliveredQty: round2(Math.max(deliveredAgainstAssignment - assignedQty, 0)),
        },
      },
    });
  } catch (error) {
    console.error("Stock status error:", error);
    return res.status(500).json({ success: false, message: "Failed to retrieve stock status" });
  }
};


// --------------------------------------------------
// ENDPOINT: Yarn Stock Table
//
// Every spinning movement and every yarn delivery is included, so the sum of
// calculatedPhysicalBalance equals the "Total Physical Stock" card.
// Records whose PI / lot / yarn count could not be resolved are NOT dropped:
// they appear as rows flagged `unresolved: true`.
//
// assignQty in each row is assigned qty minus delivered qty (per lot, never below 0).
// deliveryHistory lists date-wise qty per spinning movement type and delivery type.
// --------------------------------------------------

const buildStockTable = async () => {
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
    computeAssignments(),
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

  // --------------------------------------------------
  // YARN DYE: lot / PI / count live on the yarn color booking
  // (deliveries.yarnId = YarnColorBooking.id)
  // --------------------------------------------------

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

  // --------------------------------------------------
  // KNOWN (PI, count) COMBINATIONS PER LOT - used to complete missing PI / count
  // only when exactly ONE combination exists for the lot.
  // --------------------------------------------------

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

  // --------------------------------------------------
  // ASSIGNMENTS: complete missing PI / count, then merge identical keys
  // --------------------------------------------------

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

  // --------------------------------------------------
  // DELIVERY RESOLUTION
  // --------------------------------------------------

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

  // --------------------------------------------------
  // PI METADATA
  // --------------------------------------------------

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

  // --------------------------------------------------
  // ROW BUILDING
  // --------------------------------------------------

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

export const yarnStockTable = async (req: Request, res: Response) => {
  try {
    return res.status(200).json(await buildStockTable());
  } catch (error) {
    console.error("yarnStockTable error:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch yarn stock table data" });
  }
};