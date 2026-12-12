import prisma from "../../database/prismaClient/prisma";

type WorkOrderDateRow = {
    workOrderPlaceDate: string;
    orderType: string;
};

type TodayWorkOrderRow = {
    workOrderPlaceDate: string;
    compositions: { workOrderQty: number }[];
};

export const jobsByType = (jobs: WorkOrderDateRow[]) => {
    if (!jobs || jobs.length === 0) {
        return {};
    }

    const jobCountByType: { [type: string]: { [date: string]: number } } = {};

    jobs.forEach((job) => {
        const orderType = job.orderType;
        const date = new Date(job.workOrderPlaceDate);
        const dateKey = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;

        if (!jobCountByType[orderType]) {
            jobCountByType[orderType] = {};
        }

        jobCountByType[orderType][dateKey] = (jobCountByType[orderType][dateKey] ?? 0) + 1;
    });

    return jobCountByType;
};

export const jobsByDate = async (): Promise<{ [date: string]: number }> => {
    const date = new Date().toISOString().split("T")[0];
    if (!date) return {};

    const todayWorkOrders: TodayWorkOrderRow[] = await prisma.workOrder.findMany({
        where: { workOrderPlaceDate: date },
        select: {
            workOrderPlaceDate: true,
            compositions: {
                select: {
                    workOrderQty: true,
                },
            },
        },
    });

    if (todayWorkOrders.length === 0) return {};

    const jobsDate: { [date: string]: number } = {};

    // Aggregate only the rows returned by today's database query. The previous
    // implementation accidentally iterated over every historical work order.
    for (const workOrder of todayWorkOrders) {
        const jobDate = workOrder.workOrderPlaceDate;
        jobsDate[jobDate] = (jobsDate[jobDate] ?? 0) +
            workOrder.compositions.reduce(
                (sum, composition) => sum + (composition.workOrderQty ?? 0),
                0,
            );
    }

    return jobsDate;
};
