import type { Request, Response } from "express";
import prisma from "../../../database/prismaClient/prisma";

export const saveRentalMachineSuppliers = async (req: Request, res: Response) => {
    const { suppliers } = req.body as {
        suppliers: Array<{
            id: string;
            name: string;
            phone: string;
            address: string;
        }>;
    }

    const userId = req.user?.userId

    if (!userId) {
        return res.status(401).json({
            type: "error",
            message: "Authentication required or invalid",
        });
    }

    if (!suppliers) {
        return res.status(400).json({
            type: "error",
            message: "Required fields are missing",
        });
    }

    try {

        const saveRentalMachine = await prisma.rentalMcSupplier.createMany({
            data: suppliers?.map((sup) => ({
                machineId: sup.id,
                name: sup.name,
                phoneNo: sup.phone,
                address: sup.address,
                createdBy: Number(userId),
            })),
        });

        if (!saveRentalMachine) {
            return res.status(400).json({
                type: "error",
                message: "Failed to create new suppliers",
            });
        }

        return res.status(201).json({
            type: "success",
            message: "New supplier added",
        });

    } catch (e) {
        console.log(e);
        return res.status(500).json({
            type: "error",
            message: "Internal Server Error",
        });
    }

}