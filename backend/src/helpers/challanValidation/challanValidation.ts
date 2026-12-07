import type { Prisma } from "@prisma/client";
import prisma from "../../database/prismaClient/prisma";

interface ChallanValidationResult {
    success: boolean;
    message?: string;
    duplicate?: { id: number };
}

const FACTORY_OPTIONAL_DELIVERY_TYPES = new Set([
    "Received From Compacting",
    "Received From Reprocess",
    "Received From HEAT Set",
]);

const isFactoryOptional = (deliveryType: string) =>
    FACTORY_OPTIONAL_DELIVERY_TYPES.has(deliveryType);

// Transaction-aware form used by the main delivery endpoint.
export function challanValidation(
    tx: Prisma.TransactionClient,
    challanNo: number,
    workOrderId: string,
    toFactory: string,
    fromFactory: string,
    yarnId: number,
    deliveryType: string,
    lotNo: string,
    piId: string,
    yarnCount: string,
    batchNo: string
): Promise<ChallanValidationResult>;

// Backwards-compatible form used by the grey-received and yarn-dye endpoints.
export function challanValidation(
    challanNo: number,
    workOrderId: string,
    toFactory: string,
    fromFactory: string,
    yarnId: number,
    deliveryType: string
): Promise<ChallanValidationResult>;

export async function challanValidation(
    txOrChallanNo: Prisma.TransactionClient | number,
    challanNoOrWorkOrderId: number | string,
    workOrderIdOrToFactory: string,
    toFactoryOrFromFactory: string,
    fromFactoryOrYarnId: string | number,
    yarnIdOrDeliveryType: number | string,
    deliveryTypeOrLotNo?: string,
    lotNoOrPiId?: string,
    piIdOrYarnCount?: string,
    yarnCountOrBatchNo?: string,
    maybeBatchNo?: string
): Promise<ChallanValidationResult> {
    const hasTransaction = typeof txOrChallanNo !== "number";
    const db: Prisma.TransactionClient | typeof prisma =
        typeof txOrChallanNo === "number" ? prisma : txOrChallanNo;
    const challanNo = Number(hasTransaction ? challanNoOrWorkOrderId : txOrChallanNo);
    const workOrderId = String(hasTransaction ? workOrderIdOrToFactory : challanNoOrWorkOrderId);
    const toFactory = hasTransaction ? toFactoryOrFromFactory : workOrderIdOrToFactory;
    const fromFactory = hasTransaction ? String(fromFactoryOrYarnId) : toFactoryOrFromFactory;
    const yarnId = Number(hasTransaction ? yarnIdOrDeliveryType : fromFactoryOrYarnId);
    const deliveryType = String(hasTransaction ? deliveryTypeOrLotNo : yarnIdOrDeliveryType);
    const lotNo = hasTransaction ? lotNoOrPiId : undefined;
    const piId = hasTransaction ? piIdOrYarnCount : undefined;
    const yarnCount = hasTransaction ? yarnCountOrBatchNo : undefined;
    const batchNo = hasTransaction ? maybeBatchNo : undefined;

    const workOrder = await db.workOrder.findUnique({
        where: { id: Number(workOrderId) },
        select: { factoryName: true },
    });

    if (!workOrder) {
        return { success: false, message: "Invalid work order." };
    }

    if (!isFactoryOptional(deliveryType)) {
        const isOutbound = workOrder.factoryName === toFactory;
        const isReturn = workOrder.factoryName === fromFactory;

        if (!isOutbound && !isReturn) {
            return {
                success: false,
                message: `Invalid factory. This work order belongs to "${workOrder.factoryName}", which is neither the sending nor receiving factory on this delivery.`,
            };
        }
    }

    const where: Prisma.deliveriesWhereInput = {
        challanNo,
        toFactory,
        fromFactory,
        yarnId,
        deliveryType,
    };

    // Legacy callers do not yet pass the complete inventory identity. Keep
    // their existing duplicate semantics; the new endpoint always scopes by
    // PI + lot + batch.
    if (hasTransaction) {
        where.lotNo = lotNo ?? "";
        where.piId = piId ?? "";
        where.yarnCount = yarnCount ?? "";
        where.batchNo = batchNo ?? "NULL";
    }

    const duplicate = await db.deliveries.findFirst({
        where,
        select: { id: true },
    });

    if (duplicate) {
        return {
            success: false,
            message: hasTransaction
                ? `This challan already has a "${deliveryType}" delivery for this PI, lot and batch.`
                : `This challan already has a "${deliveryType}" delivery for this composition and factory.`,
            duplicate,
        };
    }

    return { success: true };
}
