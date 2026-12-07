import type { Request, Response } from "express";
import prisma from "../../database/prismaClient/prisma";

export const deleteChallanFromDelivery = async (req: Request, res: Response) => {
    const deliveryId = Number(req.params.deliveryId);

    if (!Number.isSafeInteger(deliveryId) || deliveryId <= 0) {
        return res.status(400).json({ message: "Invalid delivery ID", type: "error" });
    }

    try {
        const deleted = await prisma.$transaction(async (tx) => {
            const delivery = await tx.deliveries.findUnique({
                where: { id: deliveryId },
                select: {
                    id: true,
                    challanId: true,
                    challanNo: true,
                    deliveryQty: true,
                    deliveryType: true,
                },
            });

            if (!delivery) return null;

            await tx.deliveries.delete({ where: { id: delivery.id } });

            // Remove the parent challan only when no delivery rows still use it.
            if (delivery.challanId !== null) {
                const remaining = await tx.deliveries.count({
                    where: { challanId: delivery.challanId },
                });

                if (remaining === 0) {
                    await tx.challan.deleteMany({
                        where: { id: delivery.challanId },
                    });
                }
            }

            return delivery;
        });

        if (!deleted) {
            return res.status(404).json({ message: "No records found", type: "error" });
        }

        return res.status(200).json({
            message: "Delete Successful",
            deletedRecord: deleted,
            type: "success",
        });
    } catch (error) {
        console.error("[deleteChallanFromDelivery] Error:", error);
        return res.status(500).json({
            message: "Failed to delete delivery",
            type: "error",
        });
    }
};
