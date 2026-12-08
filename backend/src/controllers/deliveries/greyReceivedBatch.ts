import type { Request, Response } from "express";
import { Prisma } from "@prisma/client";
import prisma from "../../database/prismaClient/prisma";
import { challanValidation } from "../../helpers/challanValidation/challanValidation";
import { getIO } from "../../middleware/socket.io/socket";
import { generatePdfChallan } from "./generatePdfChallan";

interface GreyReceivedAllocation {
  yarnId: number;
  workOrderId: number;
  qty: number;
  lotNo?: string;
  piId?: string;
}

interface LinkedGreyDelivery {
  yarnId: number;
  workOrderId: number;
  qty: number;
  lotNo?: string;
  piId?: string;
}

// Prisma's default interactive transaction timeout is 5000 ms, which is too
// short for a batch with several allocations (P2028 "Transaction already closed").
const TRANSACTION_OPTIONS = {
  isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
  maxWait: 10000, // max time to wait for a free connection
  timeout: 30000, // max time the transaction may run
} as const;

export const createGreyReceivedBatch = async (req: Request, res: Response) => {
  try {
    const userId = Number(req.user?.userId);
    if (!req.user || !Number.isInteger(userId)) {
      return res.status(401).json({ type: "error", message: "Unauthorized" });
    }

    const {
      deliveryType,
      date,
      challanNo,
      fromFactory,
      toFactory,
      deliveryQty,
      allocations,
      linkedDelivery,
    } = req.body as {
      deliveryType?: string;
      date?: string;
      challanNo?: number | string;
      fromFactory?: string;
      toFactory?: string;
      deliveryQty?: number;
      allocations?: GreyReceivedAllocation[];
      linkedDelivery?: LinkedGreyDelivery | null;
    };

    const allowedOrderType =
      deliveryType === "Grey Received" ? "dyeingOrder" :
      deliveryType === "Grey Fabric Received" ? "knittingOrder" :
      null;

    if (!allowedOrderType || !deliveryType) {
      return res.status(400).json({
        type: "error",
        message: "This endpoint only accepts Grey Received or Grey Fabric Received.",
      });
    }
    if (!date || !challanNo || !fromFactory || !toFactory || !Array.isArray(allocations) || allocations.length < 1) {
      return res.status(400).json({ type: "error", message: "Missing batch delivery details or allocations." });
    }

    const challanNoNum = Number(challanNo);
    const totalQty = Number(deliveryQty);
    const deliveryDate = new Date(date);
    if (!Number.isInteger(challanNoNum) || challanNoNum <= 0 || !Number.isFinite(totalQty) || totalQty <= 0 || Number.isNaN(deliveryDate.getTime())) {
      return res.status(400).json({ type: "error", message: "Invalid challan number, quantity, or date." });
    }

    const normalized = allocations.map((item) => ({
      yarnId: Number(item.yarnId),
      workOrderId: Number(item.workOrderId),
      qty: Number(item.qty),
      lotNo: String(item.lotNo ?? ""),
      piId: String(item.piId ?? ""),
    }));

    if (normalized.some((item) =>
      !Number.isInteger(item.yarnId) || item.yarnId <= 0 ||
      !Number.isInteger(item.workOrderId) || item.workOrderId <= 0 ||
      !Number.isFinite(item.qty) || item.qty <= 0
    )) {
      return res.status(400).json({ type: "error", message: "Every allocation must contain valid composition, work order, and positive quantity values." });
    }

    const allocatedQty = normalized.reduce((sum, item) => sum + item.qty, 0);
    if (Math.abs(allocatedQty - totalQty) > 0.01) {
      return res.status(400).json({ type: "error", message: "Allocation total does not match the submitted Grey Received quantity." });
    }

    const compositionIds = normalized.map((item) => item.yarnId);
    if (new Set(compositionIds).size !== compositionIds.length) {
      return res.status(400).json({ type: "error", message: "Duplicate composition allocations are not allowed." });
    }

    const compositions = await prisma.composition.findMany({
      where: { id: { in: compositionIds } },
      select: {
        id: true,
        workOrderId: true,
        composition: true,
        color: true,
        orderType: true,
        workOrderQty: true,
        deliveries: {
          select: { deliveryType: true, deliveryQty: true },
        },
        workOrder: { select: { id: true, orderType: true, factoryName: true } },
      },
    });

    if (compositions.length !== normalized.length) {
      return res.status(404).json({ type: "error", message: "One or more selected compositions could not be found." });
    }

    const compositionById = new Map(compositions.map((item) => [item.id, item]));
    for (const allocation of normalized) {
      const composition = compositionById.get(allocation.yarnId);
      if (!composition || composition.workOrderId !== allocation.workOrderId ||
          composition.orderType !== allowedOrderType || composition.workOrder.orderType !== allowedOrderType) {
        return res.status(400).json({
          type: "error",
          message: `An allocation does not belong to the required ${allowedOrderType} work order.`,
        });
      }
    }

    // Recalculate each composition's outstanding quantity on the server;
    // never trust client-side proportional allocations alone.
    // for (const allocation of normalized) {
    //   const composition = compositionById.get(allocation.yarnId)!;
    //   let totalOutbound = 0;
    //   let totalReturn = 0;
    //   for (const delivery of composition.deliveries) {
    //     const type = String(delivery.deliveryType || "");
    //     const lower = type.toLowerCase();
    //     const qty = Number(delivery.deliveryQty || 0);
    //     if (lower.includes("return")) totalReturn += qty;
    //     else if (lower.includes("delivery") || lower.includes("sent")) totalOutbound += qty;
    //   }
    //   const outstanding = Math.max(0, Number(composition.workOrderQty || 0) + totalReturn - totalOutbound);
    //   if (allocation.qty - outstanding > 0.01) {
    //     return res.status(409).json({
    //       type: "error",
    //       message: `Allocation for composition ID ${allocation.yarnId} exceeds its outstanding quantity (${outstanding} kg).`,
    //     });
    //   }
    // }

    let linkedComposition: {
      id: number;
      workOrderId: number;
      orderType: string;
      workOrderQty: number | null;
      workOrder: { id: number; orderType: string; factoryName: string | null };
      deliveries: { deliveryType: string | null; deliveryQty: number | null }[];
    } | null = null;

    if (linkedDelivery) {
      const linkedYarnId = Number(linkedDelivery.yarnId);
      const linkedWorkOrderId = Number(linkedDelivery.workOrderId);
      const linkedQty = Number(linkedDelivery.qty);
      if (!Number.isInteger(linkedYarnId) || linkedYarnId <= 0 ||
          !Number.isInteger(linkedWorkOrderId) || linkedWorkOrderId <= 0 ||
          !Number.isFinite(linkedQty) || Math.abs(linkedQty - totalQty) > 0.01) {
        return res.status(400).json({ type: "error", message: "Invalid linked Dyeing Grey Delivery details or quantity." });
      }

      // One query (workOrderQty is selected here, so no second lookup is needed).
      linkedComposition = await prisma.composition.findUnique({
        where: { id: linkedYarnId },
        select: {
          id: true, workOrderId: true, orderType: true, workOrderQty: true,
          workOrder: { select: { id: true, orderType: true, factoryName: true } },
          deliveries: { select: { deliveryType: true, deliveryQty: true } },
        },
      });
      if (!linkedComposition || linkedComposition.workOrderId !== linkedWorkOrderId ||
          linkedComposition.orderType !== "dyeingOrder" ||
          linkedComposition.workOrder.orderType !== "dyeingOrder") {
        return res.status(400).json({ type: "error", message: "Selected linked composition does not belong to a Dyeing Work Order." });
      }

      let linkedOutbound = 0;
      let linkedReturns = 0;
      for (const item of linkedComposition.deliveries) {
        const type = String(item.deliveryType || "").toLowerCase();
        const qty = Number(item.deliveryQty || 0);
        if (type.includes("return")) linkedReturns += qty;
        else if (type.includes("delivery") || type.includes("sent")) linkedOutbound += qty;
      }
      const linkedOutstanding = Math.max(0, Number(linkedComposition.workOrderQty || 0) + linkedReturns - linkedOutbound);
      // if (linkedQty - linkedOutstanding > 0.01) {
      //   return res.status(409).json({ type: "error", message: `Linked Dyeing Grey Delivery exceeds outstanding quantity (${linkedOutstanding} kg).` });
      // }
      const linkedValidation = await challanValidation(
        challanNoNum, String(linkedWorkOrderId), toFactory, fromFactory, linkedYarnId, "Grey Delivery"
      );
      if (!linkedValidation.success) {
        return res.status(409).json({ type: "error", message: linkedValidation.message || "Linked Grey Delivery validation failed." });
      }
    }

    const identity = (value: string) => value.trim().toLowerCase();
    const firstComposition = compositions[0];
    if (!firstComposition) {
      return res.status(400).json({ type: "error", message: "At least one composition is required." });
    }
    if (compositions.some((item) =>
      identity(item.composition) !== identity(firstComposition.composition) ||
      identity(item.color) !== identity(firstComposition.color)
    )) {
      return res.status(400).json({ type: "error", message: "Grey Received batch allocations must belong to the same composition and color." });
    }

    const validations = await Promise.all(normalized.map(async (allocation) => {
      const result = await challanValidation(
        challanNoNum,
        String(allocation.workOrderId),
        toFactory,
        fromFactory,
        allocation.yarnId,
        String(deliveryType)
      );
      return { allocation, result };
    }));

    const failures = validations.filter((item) => !item.result.success);
    if (failures.length) {
      return res.status(409).json({
        type: "error",
        message: "Grey Received batch validation failed. Nothing was saved.",
        deliveries: failures.map(({ allocation, result }) => ({
          yarnId: allocation.yarnId,
          workOrderId: allocation.workOrderId,
          message: result.message,
        })),
      });
    }

    // Everything that can be computed before the transaction is computed here,
    // so the transaction itself only does the minimum database work.
    const deliveryMonth = deliveryDate.toLocaleString("en-US", { month: "long" });
    const linkedYarnIdNum = linkedDelivery ? Number(linkedDelivery.yarnId) : null;

    let created: { challanId: number; records: { id: number; yarnId: number | null; deliveryQty: number | null }[] };
    try {
      created = await prisma.$transaction(async (tx) => {
        // Recheck duplicate challans inside the serializable transaction to reduce
        // the chance of concurrent submissions creating duplicate movements.
        // ONE query for all allocations (was one query per allocation).
        const duplicate = await tx.deliveries.findFirst({
          where: {
            challanNo: challanNoNum,
            toFactory,
            fromFactory,
            deliveryType,
            yarnId: { in: compositionIds },
          },
          select: { yarnId: true },
        });
        if (duplicate) {
          throw new Error(`GREY_RECEIVED_DUPLICATE:${duplicate.yarnId}`);
        }

        if (linkedYarnIdNum !== null) {
          const duplicateLinked = await tx.deliveries.findFirst({
            where: {
              challanNo: challanNoNum, toFactory, fromFactory,
              yarnId: linkedYarnIdNum, deliveryType: "Grey Delivery",
            },
            select: { id: true },
          });
          if (duplicateLinked) throw new Error(`GREY_DELIVERY_DUPLICATE:${linkedYarnIdNum}`);
        }

        const challan = await tx.challan.upsert({
          where: {
            challanNo_toFactory_fromFactory: {
              challanNo: challanNoNum,
              toFactory,
              fromFactory,
            },
          },
          update: {},
          create: { challanNo: challanNoNum, challanDate: deliveryDate, toFactory, fromFactory },
          select: { id: true },
        });

        // Sequential writes on purpose: a transaction uses ONE connection, so
        // Promise.all gives no speed-up and only queues the queries.
        const records: { id: number; yarnId: number | null; deliveryQty: number | null }[] = [];

        for (const allocation of normalized) {
          const record = await tx.deliveries.create({
            data: {
              deliveryDate,
              deliveryMonth,
              challanNo: challanNoNum,
              challanId: challan.id,
              deliveryQty: allocation.qty,
              deliveryType,
              yarnId: allocation.yarnId,
              fromFactory,
              toFactory,
              yarnCompId: allocation.yarnId,
              createdBy: userId,
              lotNo: allocation.lotNo,
              piId: allocation.piId,
            } satisfies Prisma.deliveriesUncheckedCreateInput,
            select: { id: true, yarnId: true, deliveryQty: true },
          });
          records.push(record);
        }

        if (linkedDelivery && linkedYarnIdNum !== null) {
          const linkedRecord = await tx.deliveries.create({
            data: {
              deliveryDate,
              deliveryMonth,
              challanNo: challanNoNum,
              challanId: challan.id,
              deliveryQty: totalQty,
              deliveryType: "Grey Delivery",
              yarnId: linkedYarnIdNum,
              yarnCompId: linkedYarnIdNum,
              fromFactory,
              toFactory,
              createdBy: userId,
              lotNo: String(linkedDelivery.lotNo ?? ""),
              piId: String(linkedDelivery.piId ?? ""),
            } satisfies Prisma.deliveriesUncheckedCreateInput,
            select: { id: true, yarnId: true, deliveryQty: true },
          });
          records.push(linkedRecord);
        }

        return { challanId: challan.id, records };
      }, TRANSACTION_OPTIONS);
    } catch (transactionError) {
      const message = transactionError instanceof Error ? transactionError.message : "";
      if (message.startsWith("GREY_DELIVERY_DUPLICATE:")) {
        return res.status(409).json({ type: "error", message: "This challan already has a linked Grey Delivery entry for the selected Dyeing composition." });
      }
      if (message.startsWith("GREY_RECEIVED_DUPLICATE:")) {
        return res.status(409).json({
          type: "error",
          message: `This challan already has a Grey Received entry for composition ID ${message.split(":")[1]}.`,
        });
      }
      if ((transactionError as { code?: string })?.code === "P2034") {
        return res.status(409).json({
          type: "error",
          message: "A concurrent delivery changed this composition. Refresh the delivery list and try again.",
        });
      }
      if ((transactionError as { code?: string })?.code === "P2028") {
        return res.status(503).json({
          type: "error",
          message: "The database took too long to save this batch. Nothing was saved. Please try again.",
        });
      }
      throw transactionError;
    }

    // PDF generation runs AFTER the transaction, one at a time in the background,
    // so it never slows the response or competes for database connections.
    void (async () => {
      for (const record of created.records) {
        if (record.yarnId === null) continue;
        try {
          await generatePdfChallan(record.yarnId, record.id, userId);
        } catch (error: unknown) {
          console.error("Grey Received batch PDF generation failed:", error);
        }
      }
    })();

    try {
      getIO()?.emit("delivery:created", {
        challanId: created.challanId,
        deliveryType,
        count: created.records.length,
        deliveries: created.records,
      });
    } catch (error) {
      console.error("Grey Received batch socket event failed:", error);
    }

    return res.status(200).json({
      type: "success",
      message: "Grey Received quantity distributed and saved successfully.",
      data: created.records,
      meta: { recordsCreated: created.records.length, allocatedQty },
    });
  } catch (error) {
    console.error("createGreyReceivedBatch failed:", error);
    return res.status(500).json({ type: "error", message: "Internal server error" });
  }
};