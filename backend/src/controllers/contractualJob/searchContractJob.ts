import type { Request, Response } from "express";
import prisma from "../../database/prismaClient/prisma";

export const getContractJob = async (req: Request, res: Response) => {
    const jobNo = String(req.query.jobNo || "").trim();

    if (!jobNo) {
        return res.status(400).send({
            message: "Job No or Style No is required",
            type: "error",
        });
    }

    try {
        // One query that matches Job No OR Style No, so every matching
        // record (and every fabrication row) is returned.
        const results = await prisma.styleRequirement.findMany({
            where: {
                OR: [
                    { jobNo: { contains: jobNo, mode: "insensitive" } },
                    { styleNo: { contains: jobNo, mode: "insensitive" } },
                ],
            },
            select: {
                id: true,
                jobNo: true,
                styleNo: true,
                buyerName: true,
                rows: {
                    select: {
                        id: true,
                        orderQty: true,
                        composition: true,
                        color: true,
                        processLoss: true,
                    },
                },
            },
            orderBy: { jobNo: "asc" },
        });

        if (results.length > 0) {
            return res.status(200).send(results);
        }

        return res.status(404).send({
            message: "No matching Job No or Style No found",
            type: "error",
        });
    } catch (error) {
        console.error("getContractJob error:", error);

        return res.status(500).send({
            message: "Something went wrong. Please try again later",
            type: "error",
        });
    }
};