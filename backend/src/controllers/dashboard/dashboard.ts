import type { Request, Response } from "express";
import prisma from "../../database/prismaClient/prisma";
import { jobsByDate, jobsByType } from "../../helpers/dashboard-data/dashboard";
import { getRedisCached } from "../../utils/redisReadCache";

export const dashboardController = async (_req: Request, res: Response) => {
    try {
        const dashboardData = await getRedisCached(
            "dashboard:detail",
            async () => {
                // Aggregate monthly counts in PostgreSQL instead of transferring
                // every historical work order to Node.js.
                const [jobsByMonth, jobsDate] = await Promise.all([
                    prisma.workOrder.groupBy({
                        by: ["orderType", "workOrderPlaceDate"],
                        _count: { _all: true },
                    }),
                    jobsByDate(),
                ]);

                return {
                    jobsType: jobsByType(jobsByMonth),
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
