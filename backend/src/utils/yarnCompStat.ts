import prisma from "../database/prismaClient/prisma";

export const calculateYarnCompStat = (orders: any[]) => {
    const sumByType = (deliveries: any[], type: string) =>
        deliveries
            .filter((d: any) => d.deliveryType === type)
            .reduce((sum: number, d: any) => sum + Number(d.deliveryQty || 0), 0);

    return orders
        .filter(order => Array.isArray(order.workOrders) && order.workOrders.length > 0)
        .map(order => ({
            ...order,
            workOrders: (order.workOrders || []).map((work: any) => ({
                ...work,
                compositions: (work.compositions || []).map((c: any) => {
                    const bookingColor = work.yarnDyeingJobs?.find(
                        (ydj: any) => ydj.composition === c.composition && ydj.color === c.color
                    )?.color || c.color;

                    const deliveries = c.deliveries || [];

                    // const totalYarnDelivery = sumByType(deliveries, "Yarn Delivery");
                    // const greyReceived = sumByType(deliveries, "Grey Received");
                    // const totalGreyDelivery = sumByType(deliveries, "Grey Delivery");
                    // const totalGreyReturnReceived = sumByType(deliveries, "Grey Return");
                    // const totalGreyReceivedFromDyeing = sumByType(deliveries, "Grey Received From Dyeing");
                    // const totalYarnReturn = sumByType(deliveries, "Yarn Return");
                    // const totalFinishFabricReceived = sumByType(deliveries, "Finish Received");
                    // const totalSentForCompacting = sumByType(deliveries, "Sent For Compacting");
                    // const totalReceivedFromCompacting = sumByType(deliveries, "Received From Compacting");
                    // const totalSentForAop = sumByType(deliveries, "Sent for AOP");
                    // const totalReceivedForAop = sumByType(deliveries, "Received from AOP");
                    // const totalYarnDeliveryYarnDye = sumByType(deliveries, "Yarn Delivery For Yarn Dye");

                    const deliveriesWithColor2 = deliveries.map((d: any) => ({
                        ...d,
                        deliveryType: d.deliveryType,
                        color: bookingColor
                    }));

                    const YarnDeliveryWithColorDeliveryType: Record<string, number> = {};
                    deliveriesWithColor2.forEach((ele: any) => {
                        if (ele.color === bookingColor) {
                            const key = ele.deliveryType.replace(/\s+/g, "");
                            YarnDeliveryWithColorDeliveryType[key] =
                                (YarnDeliveryWithColorDeliveryType[key] || 0) + ele.deliveryQty;
                        }
                    });

                    return {
                        ...c,
                        yarnDeliveriesWithColor: YarnDeliveryWithColorDeliveryType,
                        // totalYarnDelivery,
                        // totalYarnReturn,
                        // greyReceived,
                        // totalGreyDelivery,
                        // totalGreyReceivedFromDyeing,
                        // totalGreyReturnReceived,
                        // totalFinishFabricReceived,
                        // totalSentForCompacting,
                        // totalReceivedFromCompacting,
                        // totalSentForAop,
                        // totalReceivedForAop,
                        // totalYarnDeliveryYarnDye
                    };
                })
            }))
        }));
};



// ── Style Requirement summary ──────────────────────────────────
// A StyleRequirementRow is identified ONLY by its primary key.
// Color/composition text is descriptive data, not a unique identifier.
// WorkOrder compositions carry styleRequirementRowId, and each
// composition's deliveries are loaded through the Composition relation.
export const calculateOrdersForStyleSummary = (styles: any[]) => {
    return styles.map((s: any) => {
        const workOrders = s.workOrders ?? [];
        const rows = s.rows ?? [];

        const compBreakdown = rows.map((row: any) => {
            const reconciliation = Array.isArray(row.reconciliation)
                ? row.reconciliation[0] ?? null
                : row.reconciliation ?? null;

            return {
                styleRequirementRowId: row.id,
                reconciliation,
                reconciliationDate: reconciliation?.submittedDate ?? null,
            } as Record<string, any>;
        });

        const rowIndexById = new Map<number, number>();
        rows.forEach((row: any, index: number) => {
            rowIndexById.set(Number(row.id), index);
        });

        // Compositions that could not be linked to a row. Returned to the
        // client so missing links are visible instead of silently lost.
        const unlinked: Record<string, any>[] = [];

        workOrders.forEach((workOrder: any) => {
            const orderType = workOrder.orderType || "Unknown";

            // Composition.id identifies the exact Work Order composition.
            // styleRequirementRowId links that composition to its exact
            // Style Requirement row. Never infer this link from text fields.
            (workOrder.compositions ?? []).forEach((composition: any) => {
                const rawRowId = composition.styleRequirementRowId;
                const rowId = rawRowId == null ? NaN : Number(rawRowId);
                const rowIndex = Number.isInteger(rowId)
                    ? rowIndexById.get(rowId)
                    : undefined;

                if (rowIndex === undefined) {
                    const info = {
                        styleRequirementId: s.id,
                        workOrderId: workOrder.id ?? null,
                        compositionId: composition.id ?? null,
                        styleRequirementRowId: rawRowId ?? null,
                        orderType,
                        workOrderQty: Number(composition.workOrderQty) || 0,
                    };
                    unlinked.push(info);
                    console.warn(
                        "[calculateOrdersForStyleSummary] Skipping composition with missing/invalid Style Requirement link",
                        info
                    );
                    return;
                }

                const breakdown = compBreakdown[rowIndex];

                const workOrderQty = Number(composition.workOrderQty) || 0;
                const workOrderQtyKey = `${orderType}_workOrderQty`;
                breakdown[workOrderQtyKey] =
                    (breakdown[workOrderQtyKey] ?? 0) + workOrderQty;

                (composition.deliveries ?? []).forEach((delivery: any) => {
                    // FIX: was /\\s+/g (matches a literal backslash + "s"), so spaces were never replaced
                    const deliveryType = String(delivery.deliveryType ?? "Unknown")
                        .trim()
                        .replace(/\s+/g, "_");
                    const deliveryKey = `${orderType}_${deliveryType}`;
                    breakdown[deliveryKey] =
                        (breakdown[deliveryKey] ?? 0) + (Number(delivery.deliveryQty) || 0);
                });
            });
        });

        const { workOrders: _workOrders, ...rest } = s;
        return { ...rest, compBreakdown, unlinked };
    });
};

export const findDeliveryDetail = async (id: number) => {

    if (!id) return null;

    // This function should ideally query the database to find the delivery detail by ID.
    const detail = await prisma.$queryRaw`SELECT * FROM composition WHERE id=${id}`;

    if (!detail) return null;

    return detail;
}



// export const glanceReportManagement = (styles: any[]) => {
//     return styles.map((s: any) => {
//         const workOrders = s.workOrders ?? [];
//         const deliveryTotals: Record<string, number> = {};

//         workOrders.forEach((w: any) => {
//             w.compositions?.forEach((c: any) => {
//                 (c.deliveries ?? []).forEach((d: any) => {
//                     const type = d.deliveryType?.trim().replace(/\s+/g, "") || "Unknown";
//                     deliveryTotals[type] = (deliveryTotals[type] ?? 0) + (d.deliveryQty || 0);
//                 });
//             });
//         });

//         return { ...s, deliveryTotals };
//     });
// };

export const getJobWiseGlanceTotals = (styles: any[]) => {
    return styles.map((s: any) => {
        let totalWorkOrderQty = 0;
        let totalPayableAmount = 0;
        const deliveryTotals: Record<string, number> = {};
        let factoryName = "Unknown";

        const workOrders = s.workOrders ?? [];
        if (workOrders.length > 0) {
            factoryName = workOrders[0].factoryName || "Unknown";
        }

        workOrders.forEach((w: any) => {
            const compositions = w.compositions ?? [];

            compositions.forEach((c: any) => {
                const qty = Number(c.workOrderQty) || 0;
                const price = Number(c.unitePrice) || 0;

                // 1. Calculate Job-level Qty and Payable Amount
                totalWorkOrderQty += qty;
                totalPayableAmount += qty * price;

                // 2. Aggregate Deliveries for this job
                const deliveries = c.deliveries ?? [];
                deliveries.forEach((d: any) => {
                    const type = (d.deliveryType || "").trim().replace(/\s+/g, "") || "Unknown";
                    const dQty = Number(d.deliveryQty) || 0;
                    deliveryTotals[type] = (deliveryTotals[type] ?? 0) + dQty;
                });
            });
        });

        // Calculate weighted average unit price for display purposes
        const averageUnitPrice = totalWorkOrderQty > 0 ? (totalPayableAmount / totalWorkOrderQty) : 0;

        return {
            jobNo: s.jobNo,
            id: s.id,
            factoryName,
            totalWorkOrderQty,
            averageUnitPrice,
            totalPayableAmount,
            deliveryTotals,
        };
    });
};

export const getDeliveryBreakdownByType = (styles: any[]) => {
    return styles.map((s: any) => {
        const workOrders = s.workOrders ?? [];
        const deliveryTotals: Record<string, number[]> = {};

        workOrders.forEach((w: any) => {
            w.compositions?.forEach((c: any) => {
                (c.deliveries ?? []).forEach((d: any) => {
                    // Robust normalization: trim and remove ALL whitespace
                    const rawType = d.deliveryType || "";
                    const type = rawType.trim().replace(/\s+/g, "") || "Unknown";

                    if (!deliveryTotals[type]) {
                        deliveryTotals[type] = [];
                    }
                    deliveryTotals[type].push(Number(d.deliveryQty) || 0);
                });
            });
        });

        return { ...s, deliveryTotals };
    });
};

// A dedicated helper to safely sum deliveries for a SPECIFIC composition
export const getDeliverySum = (deliveries: any[], targetType: string): number => {
    if (!Array.isArray(deliveries)) return 0;
    const normalizedTarget = (targetType || "").trim().replace(/\s+/g, "");

    return deliveries.reduce((acc, d) => {
        const normalizedType = (d.deliveryType || "").trim().replace(/\s+/g, "");
        if (normalizedType === normalizedTarget) {
            return acc + (Number(d.deliveryQty) || 0);
        }
        return acc;
    }, 0);
};

/**
 * Collects every distinct factoryName across all workOrders in all styles.
 */
export const getUniqueFactoryNames = (styles: any[]): string[] => {
    const names = new Set<string>();

    styles.forEach((s: any) => {
        (s.workOrders ?? []).forEach((w: any) => {
            const name = w.factoryName?.trim() || "Unknown";
            names.add(name);
        });
    });

    return Array.from(names);
};