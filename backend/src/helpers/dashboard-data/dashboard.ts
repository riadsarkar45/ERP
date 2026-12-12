import prisma from "../../database/prismaClient/prisma";

type WorkOrderMonthlyGroup = {
    orderType: string;
    workOrderPlaceDate: string;
    _count: { _all: number };
};

type TodayWorkOrderRow = {
    workOrderPlaceDate: string;
    compositions: { workOrderQty: number }[];
};

export const jobsByType = (groups: WorkOrderMonthlyGroup[]) => {
    if (!groups || groups.length === 0) {
        return {};
    }

    const jobCountByType: { [type: string]: { [date: string]: number } } = {};

    for (const group of groups) {
        const date = new Date(group.workOrderPlaceDate);
        const dateKey = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;

        if (!jobCountByType[group.orderType]) {
            jobCountByType[group.orderType] = {};
        }

        jobCountByType[group.orderType][dateKey] =
            (jobCountByType[group.orderType][dateKey] ?? 0) + group._count._all;
    }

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

    // Only aggregate the rows returned by today's database query.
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
