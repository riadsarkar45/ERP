import type { Request, Response } from "express";
import prisma from "../../database/prismaClient/prisma";
import { jobsByDate, jobsByType } from "../../helpers/dashboard-data/dashboard";
import { getRedisCached } from "../../utils/redisReadCache";

export const dashboardController = async (_req: Request, res: Response) => {
    try {
        const dashboardData = await getRedisCached(
            "dashboard:detail",
            async () => {
                const jobs = await prisma.workOrder.findMany({
                    select: {
                        orderType: true,
                        workOrderPlaceDate: true,
                        compositions: {
                            select: {
                                workOrderQty: true,
                                composition: true,
                            }
                        }
                    },
                });
                const jobsType = jobsByType(jobs);
                const jobsDate = await jobsByDate(jobs);
                return { jobsType, jobsDate };
            },
            15,
        );

        return res.send(dashboardData);
    } catch (error) {
        console.error("Dashboard error:", error);
        return res.status(500).json({ message: "Internal server error" });
    }
};
