import type { Request, Response } from "express";
import prisma from "../../database/prismaClient/prisma"; // Adjust path as needed

// --------------------------------------------------
// CONSTANTS
// --------------------------------------------------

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

const OPENING_CHALLAN_NO = 0;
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

// --------------------------------------------------
// TYPES
// --------------------------------------------------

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
  returnFromKnitting: number;
  deliveryForYd: number;
  returnFromYd: number;
  physicalBalance: null;
};

type PiMetadata = {
  piNo: string;
  lcNo: string;
  supplierName: string;
};

// --------------------------------------------------
// HELPER: Get Stock Start Date
// --------------------------------------------------

const getStockStartDate = async (): Promise<Date | null> => {
  const opening = await prisma.spinningYarnMovement.aggregate({
    where: {
      movementType: MOVEMENT_TYPES.IN,
      challanNo: OPENING_CHALLAN_NO,
    },
    _min: {
      movementDate: true,
    },
  });

  const first = opening._min.movementDate;
  if (!first) return null;

  return new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), first.getUTCDate()));
};

// --------------------------------------------------
// ENDPOINT: Stock Status Summary
// --------------------------------------------------

export const stockStatus = async (req: Request, res: Response) => {
  try {
    const stockStartDate = await getStockStartDate();
    const sinceStart = stockStartDate ? { deliveryDate: { gte: stockStartDate } } : {};

    const [compositions, spinningMovement, yarnMovementSinceStart] = await Promise.all([
      prisma.composition.findMany({
        where: { status: "ASSIGNED" },
        select: {
          workOrderQty: true,
          yarnColors: { select: { qty: true } },
          deliveries: {
            where: {
              deliveryType: { in: [DELIVERY_TYPES.YARN_DELIVERY, DELIVERY_TYPES.YARN_DELIVERY_FOR_YD] },
            },
            select: { deliveryQty: true },
          },
        },
      }),
      prisma.spinningYarnMovement.groupBy({
        by: ["movementType"],
        where: { movementType: { in: [MOVEMENT_TYPES.IN, MOVEMENT_TYPES.OUT] } },
        _sum: { movementQty: true },
        _count: { _all: true },
      }),
      prisma.deliveries.groupBy({
        by: ["deliveryType"],
        where: {
          deliveryType: {
            in: [
              DELIVERY_TYPES.YARN_DELIVERY,
              DELIVERY_TYPES.YARN_RETURN,
              DELIVERY_TYPES.YARN_DELIVERY_FOR_YD,
              DELIVERY_TYPES.YARN_RETURN_FROM_YD,
            ],
          },
          ...sinceStart,
        },
        _sum: { deliveryQty: true },
      }),
    ]);

    // 1. Assigned Qty
    let assignedQty = 0;
    let deliveredAgainstAssignment = 0;

    for (const composition of compositions) {
      const colorQty = composition.yarnColors.reduce((sum, yc) => sum + Number(yc.qty ?? 0), 0);
      const workOrderQty = colorQty > 0 ? colorQty : Number(composition.workOrderQty ?? 0);
      const deliveredQty = composition.deliveries.reduce((sum, d) => sum + Number(d.deliveryQty ?? 0), 0);
      assignedQty += workOrderQty;
      deliveredAgainstAssignment += deliveredQty;
    }

    // 2. Spinning Movement
    const spinningReceivedRow = spinningMovement.find((item) => item.movementType === MOVEMENT_TYPES.IN);
    const spinningReceived = spinningReceivedRow?._sum.movementQty ?? 0;
    const spinningReceivedCount = spinningReceivedRow?._count._all ?? 0;
    const spinningReturned = spinningMovement.find((item) => item.movementType === MOVEMENT_TYPES.OUT)?._sum.movementQty ?? 0;

    // 3. Knitting/YD Movement
    const sumOf = (type: string): number =>
      yarnMovementSinceStart.find((item) => item.deliveryType === type)?._sum.deliveryQty ?? 0;

    const stockYarnDelivered = sumOf(DELIVERY_TYPES.YARN_DELIVERY);
    const stockYarnReturned = sumOf(DELIVERY_TYPES.YARN_RETURN);
    const stockYarnDyeDelivered = sumOf(DELIVERY_TYPES.YARN_DELIVERY_FOR_YD);
    const stockYarnDyeReturned = sumOf(DELIVERY_TYPES.YARN_RETURN_FROM_YD);

    // 4. Calculations
    const totalStock = spinningReceived - spinningReturned - stockYarnDelivered - stockYarnDyeDelivered + stockYarnReturned + stockYarnDyeReturned;
    const assignBalance = spinningReceived - spinningReturned - assignedQty + stockYarnReturned + stockYarnDyeReturned;
    const reservedQty = Math.max(assignBalance, 0);
    const availableStock = Number(totalStock) - reservedQty;

    return res.status(200).json({
      success: true,
      data: {
        assignedStock: { totalQty: assignedQty, totalCount: compositions.length },
        assignBalance: { totalQty: assignBalance },
        reservedStock: { totalQty: reservedQty, totalCount: compositions.length },
        availableStock: { totalQty: availableStock, totalCount: spinningReceivedCount },
        totalStock: { totalQty: totalStock },
        spinningMovement: {
          received: spinningReceived,
          returned: spinningReturned,
          netMovement: spinningReceived - spinningReturned,
        },
        yarnMovement: {
          delivered: stockYarnDelivered,
          returned: stockYarnReturned,
          netMovement: stockYarnReturned - stockYarnDelivered,
        },
        yarnDyeDelivery: { delivered: stockYarnDyeDelivered },
        yarnDyeReturn: { returned: stockYarnDyeReturned, netMovement: stockYarnDyeReturned - stockYarnDyeDelivered },
        stockStartDate: stockStartDate ? toDateString(stockStartDate) : null,
        enteredStock: { totalQty: spinningReceived - spinningReturned, totalCount: spinningReceivedCount },
        reconciliation: { deliveredAgainstAssignment, overDeliveredQty: Math.max(deliveredAgainstAssignment - assignedQty, 0) },
      },
    });
  } catch (error) {
    console.error("Stock status error:", error);
    return res.status(500).json({ success: false, message: "Failed to retrieve stock status" });
  }
};

// --------------------------------------------------
// ENDPOINT: Yarn Stock Table
// --------------------------------------------------

export const yarnStockTable = async (req: Request, res: Response) => {
  try {
    const stockStartDate = await getStockStartDate();

    // Fetch all necessary data in parallel
    const [movements, assignedComps, assignedColors, deliveries] = await Promise.all([
      prisma.spinningYarnMovement.findMany({
        select: {
          movementType: true,
          movementDate: true,
          movementQty: true,
          lotNo: true,
          yarnCount: true,
          yarnPoItems: {
            select: {
              composition: true,
              yarnPo: { select: { piNo: true, lcNo: true, supplierName: true } },
            },
          },
        },
        orderBy: { movementDate: "asc" },
      }),
      prisma.composition.groupBy({
        by: ["piId", "lotNo", "yarnCount"],
        where: {
          status: ASSIGNED_STATUS,
          workOrder: { isCancelled: false },
          lotNo: { not: null },
        },
        _sum: { workOrderQty: true },
      }),
      prisma.yarnColorBooking.groupBy({
        by: ["piId", "lotNo", "yarnCount"],
        where: {
          lotNo: { not: null },
          composition: { status: ASSIGNED_STATUS, workOrder: { isCancelled: false } },
        },
        _sum: { qty: true },
      }),
      prisma.deliveries.findMany({
        where: {
          ...(stockStartDate ? { deliveryDate: { gte: stockStartDate } } : {}),
          OR: [
            { deliveryType: { equals: DELIVERY_TYPES.YARN_DELIVERY, mode: "insensitive" } },
            { deliveryType: { equals: DELIVERY_TYPES.YARN_RETURN, mode: "insensitive" } },
            { deliveryType: { equals: DELIVERY_TYPES.YARN_DELIVERY_FOR_YD, mode: "insensitive" } },
            { deliveryType: { equals: DELIVERY_TYPES.YARN_RETURN_FROM_YD, mode: "insensitive" } },
          ],
        },
        select: {
          id: true,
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

    // --------------------------------------------------
    // STRICT RESOLUTION LOGIC
    // --------------------------------------------------

    const resolvedDeliveries = deliveries.map((delivery) => {
      const comp = delivery.composition;
      
      // 1. Try direct fields from Delivery
      let piNo = clean(delivery.piId);
      let lotNo = clean(delivery.lotNo);
      let yarnCount = clean(delivery.yarnCount);
      const batchNo = clean(delivery.batchNo);

      // 2. Fallback to Composition
      if (!piNo) piNo = clean(comp?.piId);
      if (!lotNo) lotNo = clean(comp?.lotNo);
      if (!yarnCount) yarnCount = clean(comp?.yarnCount);

      // 3. Special handling for Yarn Dyeing (where Comp might be generic, but Colors are specific)
      if (lotNo && comp?.yarnColors?.length) {
        const matches = comp.yarnColors.filter(
          (color) => normalize(color.lotNo) === normalize(lotNo) && (!piNo || normalize(color.piId) === normalize(piNo))
        );
        
        const distinctCounts = [...new Set(matches.map((c) => clean(c.yarnCount)).filter(Boolean))];
        
        // Only auto-resolve if there is exactly one unique count for this lot/pi
        if (!yarnCount && distinctCounts.length === 1) {
          yarnCount = distinctCounts[0] ?? "";
        }
        
        if (!piNo && matches.length === 1) {
          piNo = clean(matches[0]?.piId);
        }
      }

      return { delivery, lotNo, piNo, yarnCount, batchNo };
    });

    // Identify ambiguous rows that cannot be safely calculated
    const ambiguousIds = resolvedDeliveries
      .filter(item => !item.piNo || !item.lotNo || !item.yarnCount)
      .map(item => item.delivery.id);

    // Filter out ambiguous rows for calculation to ensure 100% accuracy of the remaining data
    const validDeliveries = resolvedDeliveries.filter(item => item.piNo && item.lotNo && item.yarnCount);

    // --------------------------------------------------
    // AGGREGATION
    // --------------------------------------------------

    const piNumbers = new Set<string>();
    
    movements.forEach(m => {
      const pi = clean(m.yarnPoItems?.yarnPo?.piNo);
      if (pi) piNumbers.add(pi);
    });
    assignedComps.forEach(c => { if (c.piId) piNumbers.add(clean(c.piId)); });
    assignedColors.forEach(c => { if (c.piId) piNumbers.add(clean(c.piId)); });
    validDeliveries.forEach(d => { if (d.piNo) piNumbers.add(d.piNo); });

    const piMasters = piNumbers.size
      ? await prisma.yarnPoModel.findMany({
          where: { piNo: { in: Array.from(piNumbers) } },
          select: { piNo: true, lcNo: true, supplierName: true },
        })
      : [];

    const piMetadata = new Map<string, PiMetadata>();
    piMasters.forEach(pi => {
      piMetadata.set(normalize(pi.piNo), {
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
          returnFromKnitting: 0,
          deliveryForYd: 0,
          returnFromYd: 0,
          physicalBalance: null,
        };
        rows.set(key, row);
      }
      return row;
    };

    const updateDate = (row: YarnStockRow, date: Date) => {
      const formatted = toDateString(date);
      if (!row.date || formatted < row.date) row.date = formatted;
    };

    // 1. Spinning Movements
    for (const m of movements) {
      const lotNo = clean(m.lotNo);
      if (!lotNo) continue;
      const yarnCount = clean(m.yarnCount);
      const piNo = clean(m.yarnPoItems?.yarnPo?.piNo);
      const row = getRow(piNo, lotNo, yarnCount);
      
      const type = normalize(m.movementType);
      if (type === MOVEMENT_TYPES.IN) row.received += m.movementQty;
      else if (type === MOVEMENT_TYPES.OUT) row.returnSpinning += m.movementQty;
      
      updateDate(row, m.movementDate);
      if (!row.composition) row.composition = clean(m.yarnPoItems?.composition);
    }

    // 2. Assignments (Compositions)
    for (const c of assignedComps) {
      const lotNo = clean(c.lotNo);
      if (!lotNo) continue;
      const row = getRow(clean(c.piId), lotNo, clean(c.yarnCount));
      row.assignQty += c._sum.workOrderQty ?? 0;
    }

    // 3. Assignments (Yarn Colors)
    for (const c of assignedColors) {
      const lotNo = clean(c.lotNo);
      if (!lotNo) continue;
      const row = getRow(clean(c.piId), lotNo, clean(c.yarnCount));
      row.assignQty += c._sum.qty ?? 0;
    }

    // 4. Deliveries (Only Valid Ones)
    for (const item of validDeliveries) {
      const { delivery, lotNo, piNo, yarnCount, batchNo } = item;
      const type = normalize(delivery.deliveryType);
      
      // Yarn returned from dyeing goes into a specific batch bucket
      const stockBatchNo = type === DELIVERY_TYPES.YARN_RETURN_FROM_YD ? batchNo : "";
      
      const row = getRow(piNo, lotNo, yarnCount, stockBatchNo);

      if (type === DELIVERY_TYPES.YARN_DELIVERY) row.deliveryKnitting += delivery.deliveryQty;
      else if (type === DELIVERY_TYPES.YARN_RETURN) row.returnFromKnitting += delivery.deliveryQty;
      else if (type === DELIVERY_TYPES.YARN_DELIVERY_FOR_YD) row.deliveryForYd += delivery.deliveryQty;
      else if (type === DELIVERY_TYPES.YARN_RETURN_FROM_YD) row.returnFromYd += delivery.deliveryQty;

      updateDate(row, delivery.deliveryDate);
    }

    // --------------------------------------------------
    // FINAL RESPONSE
    // --------------------------------------------------

    const data = Array.from(rows.values())
      .map((row) => {
        const received = round2(row.received);
        const returnSpinning = round2(row.returnSpinning);
        const assignQty = round2(row.assignQty);
        const deliveryKnitting = round2(row.deliveryKnitting);
        const returnFromKnitting = round2(row.returnFromKnitting);
        const deliveryForYd = round2(row.deliveryForYd);
        const returnFromYd = round2(row.returnFromYd);

        return {
          ...row,
          received,
          returnSpinning,
          assignQty,
          openingStock: 0,
          assignBalance: round2(received - returnSpinning - assignQty + returnFromKnitting + returnFromYd),
          deliveryKnitting,
          returnFromKnitting,
          deliveryForYd,
          returnFromYd,
          calculatedPhysicalBalance: round2(received - returnSpinning - deliveryKnitting - deliveryForYd + returnFromKnitting + returnFromYd),
          noSpinningRecord: received === 0 && returnSpinning === 0,
        };
      })
      .sort((a, b) =>
        a.date.localeCompare(b.date) ||
        a.piNo.localeCompare(b.piNo) ||
        a.lot.localeCompare(b.lot) ||
        a.yarnCount.localeCompare(b.yarnCount)
      );

    return res.status(200).json({
      success: true,
      total: data.length,
      data,
      lotPhysicalBalances: [],
      // CRITICAL: Send back IDs of skipped records so the user knows data is incomplete
      ambiguousDeliveryIds: ambiguousIds.length > 0 ? ambiguousIds : undefined,
    });

  } catch (error) {
    console.error("yarnStockTable error:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch yarn stock table data" });
  }
};