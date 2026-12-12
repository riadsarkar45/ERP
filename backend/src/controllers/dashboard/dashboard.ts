import type { Request, Response } from "express";
import prisma from "../../database/prismaClient/prisma";
import { jobsByDate, jobsByType } from "../../helpers/dashboard-data/dashboard";
import { getRedisCached } from "../../utils/redisReadCache";

export const dashboardController = async (_req: Request, res: Response) => {
    try {
        const dashboardData = await getRedisCached(
            "dashboard:detail",
            async () => {
                // The monthly chart needs only these two scalar fields.
                // Loading every composition here unnecessarily multiplies rows
                // transferred from PostgreSQL and increases Node.js memory use.
                const [jobs, jobsDate] = await Promise.all([
                    prisma.workOrder.findMany({
                        select: {
                            orderType: true,
                            workOrderPlaceDate: true,
                        },
                    }),
                    jobsByDate(),
                ]);

                return {
                    jobsType: jobsByType(jobs),
                    jobsDate,
                };
            },
            15,
        );

        return res.send(dashboardData);
    } catch (error) {
        console.error("Dashboard error:", error);
        return res.status(500).json({ message: "Internal server error" });
    }
};
