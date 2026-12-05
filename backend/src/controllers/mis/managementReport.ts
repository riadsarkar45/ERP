import type { Request, Response } from "express";
import prisma from "../../database/prismaClient/prisma";
import { managementViewData } from "./dataStructer";
import { getRedisCached } from "../../utils/redisReadCache";

const DEFAULT_LIMIT = 30;

export const managementReport = async (req: Request, res: Response) => {
    const { orderType } = req.params as { orderType?: string };
    const { page = "1", limit = String(DEFAULT_LIMIT), jobNo } = req.query as {
        page?: string;
        limit?: string;
        jobNo?: string;
    };

    if (!orderType) {
        return res.status(400).send({ message: "Order Type is missing" });
    }

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.max(1, parseInt(limit, 10) || DEFAULT_LIMIT);
    const selectedJobNos = jobNo
        ? jobNo.split(",").map((j) => j.trim()).filter(Boolean).sort()
        : [];
    const hasFilter = selectedJobNos.length > 0;
    const whereClause = hasFilter ? { jobNo: { in: selectedJobNos } } : {};
    const cacheKey = [
        "mis:management",
        orderType,
        pageNum,
        limitNum,
        selectedJobNos.join(","),
    ].join(":");

    try {
        const responseData = await getRedisCached(
            cacheKey,
            async () => {
                const [jobs, totalCount] = await Promise.all([
                    prisma.jobs.findMany({
                        where: whereClause,
                        select: {
                            jobNo: true,
                            workOrders: {
                                where: { orderType },
                                select: {
                                    compositions: {
                                        select: {
                                            workOrderQty: true,
                                            deliveries: {
                                                select: {
                                                    deliveryQty: true,
                                                    deliveryType: true,
                                                },
                                            },
                                        },
                                    },
                                },
                            },
                        },
                        orderBy: { jobNo: "asc" },
                        ...(hasFilter ? {} : { skip: (pageNum - 1) * limitNum, take: limitNum }),
                    }),
                    prisma.jobs.count({ where: whereClause }),
                ]);

                return {
                    data: managementViewData(jobs),
                    totalCount,
                    page: pageNum,
                    limit: hasFilter ? totalCount : limitNum,
                    hasMore: hasFilter ? false : pageNum * limitNum < totalCount,
                };
            },
            20,
        );

        return res.send(responseData);
    } catch (error) {
        console.error("Management report error:", error);
        return res.status(500).send({ message: "Failed to load management report" });
    }
};

export const getJobNumbers = async (_req: Request, res: Response) => {
    try {
        const responseData = await getRedisCached(
            "mis:job-numbers",
            async () => {
                const jobs = await prisma.jobs.findMany({
                    select: { jobNo: true },
                    orderBy: { jobNo: "asc" },
                });
                return { jobNumbers: jobs.map((j) => j.jobNo) };
            },
            60,
        );

        return res.send(responseData);
    } catch (error) {
        console.error("Job number lookup failed:", error);
        return res.status(500).send({ message: "Failed to load job numbers" });
    }
};
