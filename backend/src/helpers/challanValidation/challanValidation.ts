import type { Prisma } from "@prisma/client";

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

export const challanValidation = async (
    tx: Prisma.TransactionClient,
    challanNo: number,
    workOrderId: string,
    toFactory: string,
    fromFactory: string,
    yarnId: number,
    deliveryType: string,
    lotNo: string,
    piId: string,
    batchNo: string
): Promise<ChallanValidationResult> => {
    const workOrder = await tx.workOrder.findUnique({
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

    // A PI can contain multiple lots and yarn counts. Duplicate detection must
    // therefore be scoped to the actual PI/lot/batch identity, not PI alone.
    const duplicate = await tx.deliveries.findFirst({
        where: {
            challanNo,
            toFactory,
            fromFactory,
            yarnId,
            deliveryType,
            lotNo,
            piId,
            batchNo,
        },
        select: { id: true },
    });

    if (duplicate) {
        return {
            success: false,
            message: `This challan already has a "${deliveryType}" delivery for this PI, lot and batch.`,
            duplicate,
        };
    }

    return { success: true };
};
