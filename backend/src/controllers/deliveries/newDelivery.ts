import type { Request, Response } from "express";
import { Prisma } from "@prisma/client";
import prisma from "../../database/prismaClient/prisma";
import { challanValidation } from "../../helpers/challanValidation/challanValidation";
import { getIO } from "../../middleware/socket.io/socket";
import { generatePdfChallan } from "./generatePdfChallan";

interface DeliveryItem {
    deliveryType: string;
    qty: number;
}

interface UpdateJobsBody {
    toFactory?: string;
    fromFactory?: string;
    date: string;
    challanNo: number;
    lotNo?: string;
    piId?: string;
    yarnCount?: string;
    batchNo?: string;
    deliveries: DeliveryItem[];
}

const FACTORY_OPTIONAL_DELIVERY_TYPES = new Set([
    "Received From Compacting",
    "Received From Reprocess",
    "Received From HEAT Set",
]);

const emitProgress = (event: string, payload: Record<string, unknown>) => {
    const io = getIO();
    if (!io) return;
    io.emit(event, payload);
};

class DeliveryValidationError extends Error {
    constructor(public failures: Array<Record<string, unknown>>) {
        super("Delivery validation failed");
    }
}

export const updateJobs = async (req: Request, res: Response) => {
    const requestStart = process.hrtime.bigint();

    try {
        const { yarnId, workOrderId: queryWorkOrderId } = req.query as {
            yarnId: string;
            workOrderId?: string;
        };
        const body = (req.body ?? {}) as UpdateJobsBody;
        const {
            toFactory,
            fromFactory,
            date,
            challanNo,
            lotNo,
            piId,
            yarnCount: requestedYarnCount,
            batchNo,
            deliveries,
        } = body;

        if (!date || challanNo === undefined || challanNo === null ||
            !Array.isArray(deliveries) || deliveries.length === 0) {
            return res.status(400).json({
                type: "error",
                message: "date, challanNo and a non-empty deliveries array are required",
            });
        }

        const invalidDelivery = deliveries.find((item) =>
            !item ||
            typeof item.deliveryType !== "string" ||
            !item.deliveryType.trim() ||
            !Number.isFinite(Number(item.qty)) ||
            Number(item.qty) <= 0
        );
        if (invalidDelivery) {
            return res.status(400).json({
                type: "error",
                message: "Every delivery entry must contain a deliveryType and a positive quantity",
            });
        }

        const yarnIdNum = Number(yarnId);
        if (!Number.isSafeInteger(yarnIdNum) || yarnIdNum <= 0) {
            return res.status(400).json({ type: "error", message: "Invalid or missing yarnId" });
        }

        const challanNoNum = Number(challanNo);
        if (!Number.isSafeInteger(challanNoNum) || challanNoNum <= 0) {
            return res.status(400).json({ type: "error", message: "Invalid challanNo" });
        }

        const deliveryDate = new Date(date);
        if (Number.isNaN(deliveryDate.getTime())) {
            return res.status(400).json({ type: "error", message: "Invalid date" });
        }

        const userId = Number(req.user?.userId);
        if (!req.user || !Number.isSafeInteger(userId) || userId <= 0) {
            return res.status(401).json({ type: "error", message: "Unauthorized" });
        }

        const checkYarnIfExist = await prisma.composition.findUnique({
            where: { id: yarnIdNum },
            select: {
                id: true,
                workOrderId: true,
                orderType: true,
                piId: true,
                lotNo: true,
                yarnCount: true,
                yarnColors: {
                    select: { piId: true, lotNo: true, yarnCount: true },
                },
            },
        });

        if (!checkYarnIfExist) {
            return res.status(404).json({ type: "error", message: "Yarn not found" });
        }

        const resolvedWorkOrderId =
            checkYarnIfExist.workOrderId ??
            (queryWorkOrderId ? Number(queryWorkOrderId) : null);

        if (resolvedWorkOrderId === null ||
            resolvedWorkOrderId === undefined ||
            !Number.isSafeInteger(Number(resolvedWorkOrderId))) {
            return res.status(400).json({
                type: "error",
                message: "Work order not found for this yarn",
            });
        }

        // Only yarn stock movements require PI + lot + count. Fabric-only
        // deliveries (grey/finish/AOP/compacting) remain valid without them.
        const requiresYarnIdentity =
            checkYarnIfExist.orderType === "yarnDyeingOrder" ||
            deliveries.some((item) => /yarn/i.test(item.deliveryType));

        let storedLotNo = "NULL";
        let storedPiId = "NULL";
        let resolvedYarnCount = "";

        if (requiresYarnIdentity) {
            const normalizedLot = typeof lotNo === "string" ? lotNo.trim().toUpperCase() : "";
            const normalizedPi = typeof piId === "string" ? piId.trim().toUpperCase() : "";
            const normalizedCount = typeof requestedYarnCount === "string"
                ? requestedYarnCount.trim().toUpperCase()
                : "";

            // if (!normalizedLot || !normalizedPi) {
            //     return res.status(400).json({
            //         type: "error",
            //         message: "Select PI and lot for yarn inventory deliveries",
            //     });
            // }

            const bookingMatches = checkYarnIfExist.yarnColors.filter((color) =>
                (color.lotNo ?? "").trim().toUpperCase() === normalizedLot &&
                (color.piId ?? "").trim().toUpperCase() === normalizedPi &&
                (!normalizedCount || (color.yarnCount ?? "").trim().toUpperCase() === normalizedCount)
            );

            // if (checkYarnIfExist.yarnColors.length > 0 && bookingMatches.length === 0) {
            //     return res.status(409).json({
            //         type: "error",
            //         message: "The selected PI and lot/count do not belong to this composition's yarn booking",
            //     });
            // }

            // if (checkYarnIfExist.yarnColors.length === 0) {
            //     const compositionPi = (checkYarnIfExist.piId ?? "").trim().toUpperCase();
            //     const compositionLot = (checkYarnIfExist.lotNo ?? "").trim().toUpperCase();
            //     const compositionCount = (checkYarnIfExist.yarnCount ?? "").trim().toUpperCase();

            //     if (!compositionPi || !compositionLot ||
            //         compositionPi !== normalizedPi ||
            //         compositionLot !== normalizedLot ||
            //         (normalizedCount && compositionCount !== normalizedCount)) {
            //         return res.status(409).json({
            //             type: "error",
            //             message: "The selected PI and lot/count do not exactly match this composition's stock identity",
            //         });
            //     }
            // }

            const bookingCounts = new Set(
                bookingMatches
                    .map((item) => (item.yarnCount ?? "").trim().toUpperCase())
                    .filter(Boolean)
            );

            resolvedYarnCount =
                normalizedCount ||
                [...bookingCounts][0] ||
                (checkYarnIfExist.yarnCount ?? "").trim().toUpperCase();

            if (!resolvedYarnCount || (bookingCounts.size > 1 && !normalizedCount)) {
                return res.status(409).json({
                    type: "error",
                    message: "This PI and lot map to multiple yarn counts. Select the exact yarn count.",
                    yarnCounts: [...bookingCounts],
                });
            }

            storedLotNo = lotNo!.trim();
            storedPiId = piId!.trim();
        }

        const deliveryTypes = new Set(deliveries.map((item) => item.deliveryType.trim()));
        const hasFactoryOptionalType = [...deliveryTypes].some((type) =>
            FACTORY_OPTIONAL_DELIVERY_TYPES.has(type)
        );
        const hasRegularType = [...deliveryTypes].some((type) =>
            !FACTORY_OPTIONAL_DELIVERY_TYPES.has(type)
        );

        if (hasFactoryOptionalType && hasRegularType) {
            return res.status(400).json({
                type: "error",
                message: "Factory-optional process deliveries cannot be mixed with factory-to-factory deliveries in one challan",
            });
        }

        if (!hasFactoryOptionalType && (!toFactory?.trim() || !fromFactory?.trim())) {
            return res.status(400).json({
                type: "error",
                message: "toFactory and fromFactory are required for this delivery type",
            });
        }

        const cleanToFactory = toFactory?.trim() ?? "";
        const cleanFromFactory = fromFactory?.trim() ?? "";
        const cleanBatchNo = typeof batchNo === "string" && batchNo.trim()
            ? batchNo.trim()
            : "NULL";

        const needsActualYdBatch = deliveries.some((item) =>
            ["YARN RETURN FROM YARN DYE", "YARN RECEIVED FROM YARN DYE"]
                .includes(item.deliveryType.trim().toUpperCase())
        );

        if (needsActualYdBatch && cleanBatchNo === "NULL") {
            return res.status(400).json({
                type: "error",
                message: "Actual Y/D Batch No is required when receiving yarn back from yarn dyeing",
            });
        }

        const requestIdentities = new Set<string>();
        for (const item of deliveries) {
            const identity = JSON.stringify([
                challanNoNum,
                cleanToFactory,
                cleanFromFactory,
                yarnIdNum,
                item.deliveryType.trim(),
                storedPiId.toUpperCase(),
                storedLotNo.toUpperCase(),
                resolvedYarnCount.toUpperCase(),
                cleanBatchNo.toUpperCase(),
            ]);

            if (requestIdentities.has(identity)) {
                return res.status(409).json({
                    type: "error",
                    message: "The request contains duplicate delivery rows for the same PI, lot, count, batch and delivery type",
                });
            }
            requestIdentities.add(identity);
        }

        // All validations run before writes. Challan upsert and delivery rows
        // commit atomically so a failed request cannot leave an empty challan.
        const dbWriteStart = process.hrtime.bigint();
        const result = await prisma.$transaction(async (tx) => {
            const validations = await Promise.all(
                deliveries.map((delivery) =>
                    challanValidation(
                        tx,
                        challanNoNum,
                        String(resolvedWorkOrderId),
                        cleanToFactory,
                        cleanFromFactory,
                        checkYarnIfExist.id,
                        delivery.deliveryType.trim(),
                        storedLotNo,
                        storedPiId,
                        resolvedYarnCount || "NULL",
                        cleanBatchNo
                    )
                )
            );

            const failures = validations
                .map((validation, index) => ({
                    validation,
                    deliveryType: deliveries[index]?.deliveryType ?? "Unknown",
                }))
                .filter((item) => !item.validation.success);

            if (failures.length) {
                throw new DeliveryValidationError(failures);
            }

            const challan = await tx.challan.upsert({
                where: {
                    challanNo_toFactory_fromFactory: {
                        challanNo: challanNoNum,
                        toFactory: cleanToFactory,
                        fromFactory: cleanFromFactory,
                    },
                },
                create: {
                    challanNo: challanNoNum,
                    challanDate: deliveryDate,
                    toFactory: cleanToFactory,
                    fromFactory: cleanFromFactory,
                    yarnCompId: checkYarnIfExist.id,
                },
                update: {},
                select: { id: true },
            });

            const inserted = [];
            for (const delivery of deliveries) {
                inserted.push(await tx.deliveries.create({
                    data: {
                        deliveryDate,
                        deliveryMonth: deliveryDate.toLocaleString("en-US", { month: "long" }),
                        challanNo: challanNoNum,
                        challanId: challan.id,
                        deliveryQty: Number(delivery.qty),
                        deliveryType: delivery.deliveryType.trim(),
                        yarnId: checkYarnIfExist.id,
                        fromFactory: cleanFromFactory,
                        toFactory: cleanToFactory,
                        yarnCompId: checkYarnIfExist.id,
                        createdBy: userId,
                        lotNo: storedLotNo,
                        piId: storedPiId,
                        yarnCount: resolvedYarnCount || null,
                        batchNo: cleanBatchNo,
                    },
                    select: { id: true },
                }));
            }

            return { challanId: challan.id, inserted };
        }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

        const dbWriteMs = Number(process.hrtime.bigint() - dbWriteStart) / 1_000_000;
        const lastInsertedId = Number(result.inserted[result.inserted.length - 1]?.id);

        Promise.resolve(
            generatePdfChallan(checkYarnIfExist.id, lastInsertedId, userId)
        ).catch((pdfErr: unknown) => console.error("generatePdfChallan failed:", pdfErr));

        try {
            emitProgress("delivery:created", {
                challanId: result.challanId,
                workOrderId: resolvedWorkOrderId,
                yarnId: yarnIdNum,
                count: result.inserted.length,
                deliveries: result.inserted,
                dbWriteMs,
            });
        } catch (socketErr) {
            console.error("emitProgress failed:", socketErr);
        }

        const totalMs = Number(process.hrtime.bigint() - requestStart) / 1_000_000;
        return res.status(200).json({
            type: "success",
            message: "Delivery quantity updated successfully",
            data: result.inserted,
            meta: {
                recordsCreated: result.inserted.length,
                dbWriteMs: Math.round(dbWriteMs * 100) / 100,
                totalMs: Math.round(totalMs * 100) / 100,
            },
        });
    } catch (error) {
        if (error instanceof DeliveryValidationError) {
            return res.status(409).json({
                type: "error",
                message: "One or more delivery validations failed",
                deliveries: error.failures,
            });
        }

        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2034") {
            return res.status(409).json({
                type: "error",
                message: "A concurrent delivery changed this challan. Please refresh and retry.",
            });
        }

        console.error(error);
        return res.status(500).json({ type: "error", message: "Internal server error" });
    }
};
