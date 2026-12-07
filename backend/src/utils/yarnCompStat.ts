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

// ── Key helpers ──────────────────────────────────────────────
// Normalize text so case, extra spaces and null/undefined never break matching
const norm = (v: unknown): string =>
    String(v ?? "")
        .trim()
        .toLowerCase()
        .replace(/\s+/g, " ");

const looseKey = (color: unknown, composition: unknown): string =>
    `${norm(color)}|${norm(composition)}`;

const fullKey = (
    color: unknown,
    composition: unknown,
    additional: unknown
): string => `${looseKey(color, composition)}|${norm(additional)}`;

// ── Main ─────────────────────────────────────────────────────
export const calculateOrdersForStyleSummary = (styles: any[]) => {
    return styles.map((s: any) => {
        const workOrders = s.workOrders ?? [];
        const rows = s.rows ?? [];
        const unlinked: any[] = [];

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

        // Lookups: every key maps to a LIST of row indexes, so duplicates aren't lost
        const rowIndexById = new Map<number | string, number>();
        const rowsByFullKey = new Map<string, number[]>();
        const rowsByLooseKey = new Map<string, number[]>();

        const push = (m: Map<string, number[]>, k: string, i: number) => {
            const arr = m.get(k);
            if (arr) arr.push(i);
            else m.set(k, [i]);
        };

        rows.forEach((row: any, index: number) => {
            rowIndexById.set(row.id, index);
            push(rowsByFullKey, fullKey(row.color, row.composition, row.additional), index);
            push(rowsByLooseKey, looseKey(row.color, row.composition), index);
        });

        // Resolves which row a work-order composition / yarn job belongs to
        const resolveRowIndex = (
            item: any,
            color: unknown,
            composition: unknown,
            occurrenceCounter: Map<string, number>
        ): number | undefined => {
            // 1. Best: explicit FK. Editing color/composition can no longer break the link.
            if (item.styleRequirementRowId != null) {
                const byId = rowIndexById.get(item.styleRequirementRowId);
                if (byId !== undefined) return byId;
                // FK points to a row that isn't in this list -> fall through to text matching
            }

            // 2. Old data without FK: color + composition + additional
            let candidates = rowsByFullKey.get(fullKey(color, composition, item.additional));

            // 3. Fallback: color + composition only
            if (!candidates?.length) {
                candidates = rowsByLooseKey.get(looseKey(color, composition));
            }
            if (!candidates?.length) return undefined;
            if (candidates.length === 1) return candidates[0];

            // 4. Still ambiguous: nth item with this key -> nth duplicate row
            const k = fullKey(color, composition, item.additional);
            const n = occurrenceCounter.get(k) ?? 0;
            occurrenceCounter.set(k, n + 1);

            return candidates[Math.min(n, candidates.length - 1)];
        };

        workOrders.forEach((w: any) => {
            const orderType = w.orderType || "Unknown";
            // reset per work order, so each work order's compositions map to rows in order
            const occurrence = new Map<string, number>();

            // ── 1. Standard compositions ──
            if (orderType !== "yarnDyeingOrder" && w.compositions) {
                w.compositions.forEach((c: any) => {
                    const idx = resolveRowIndex(c, c.color, c.composition, occurrence);
                    if (idx === undefined) {
                        console.warn(
                            `[calculateOrdersForStyleSummary] styleReq id=${s.id}: no row for color="${c.color}" composition="${c.composition}" rowId=${c.styleRequirementRowId ?? "none"}`
                        );
                        return;
                    }

                    const breakdown = compBreakdown[idx];

                    if (typeof c.workOrderQty === "number") {
                        const wqKey = `${orderType}_workOrderQty`;
                        breakdown[wqKey] = (breakdown[wqKey] ?? 0) + c.workOrderQty;
                    }

                    (c.deliveries ?? []).forEach((d: any) => {
                        const t = String(d.deliveryType ?? "Unknown").replace(/\s+/g, "_");
                        const deliveryKey = `${orderType}_${t}`;
                        breakdown[deliveryKey] = (breakdown[deliveryKey] ?? 0) + (d.deliveryQty || 0);
                    });
                });
            }

            // ── 2. Yarn dyeing jobs ──
            if (orderType === "yarnDyeingOrder" && w.yarnDyeingJobs) {
                w.yarnDyeingJobs.forEach((yj: any) => {
                    const idx = resolveRowIndex(yj, yj.bookingColor, yj.composition, occurrence);
                    if (idx === undefined) return;

                    if (typeof yj.qty === "number") {
                        const wqKey = `${orderType}_workOrderQty`;
                        compBreakdown[idx][wqKey] = (compBreakdown[idx][wqKey] ?? 0) + yj.qty;
                    }
                });
            }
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