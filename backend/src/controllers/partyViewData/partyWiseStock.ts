import type { Request, Response } from "express";
import prisma from "../../database/prismaClient/prisma";
import { getRedisCached } from "../../utils/redisReadCache";

/* ------------------------------------------------------------------ */
/* Types                                                               */
/* ------------------------------------------------------------------ */
type OrderKey = "knittingOrder" | "dyeingOrder" | "aopOrder" | "yarnDyeingOrder";

interface DeliveryTypeTotal {
    deliveryType: string;
    totalQty: number;
}

interface FactoryStockResponse {
    factoryName: string;
    deliveryTypeWiseTotal: DeliveryTypeTotal[];
}

interface MonthOption {
    key: string;
    label: string;
}

/* ------------------------------------------------------------------ */
/* Config                                                              */
/* ------------------------------------------------------------------ */
const ORDER_DELIVERY_TYPES: Record<OrderKey, string[]> = {
    knittingOrder: ["Yarn Delivery", "Yarn Return", "Grey Fabric Received"],
    dyeingOrder: ["Grey Delivery", "Grey Return", "Grey Received", "Finish Received"],
    aopOrder: ["Sent For Aop", "Return From Aop", "Received From Aop", "AOP Finish Fabric Rcvd"],
    yarnDyeingOrder: [
        "Yarn Delivery For Yarn Dye",
        "Yarn Return From Yarn Dye",
        "Yarn Received From Yarn Dye",
        "Finish Received",
    ],
};

const FINISH_KEY = "finishFabric";
const FINISH_SOURCES = [
    { orderType: "dyeingOrder", deliveryType: "Finish Received", label: "Dyeing Finish Received" },
    { orderType: "aopOrder", deliveryType: "AOP Finish Fabric Rcvd", label: "AOP Finish Received" },
] as const;

const FINISH_KEEP_FACTORIES = [
    "sm", "sm sourcing", "apparel today", "apparel", "atl", "mango", "mango tex",
    "actl", "advanced", "mng", "ADVANCED COMPOSITE", "APPAREL TODAY", "MANGO TEX", "SM SOURCING",
];

const DELIVERY_TO_FACTORY_FIELD = "toFactory";
const UNKNOWN_BUYER = "Unknown Buyer";
const UNKNOWN_JOB = "Unknown Job";

const normName = (s: unknown) => String(s ?? "").toLowerCase().replace(/\s+/g, " ").trim();
const FINISH_KEEP_SET = new Set(FINISH_KEEP_FACTORIES.map(normName));

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const CACHE_TTL_MS = 5 * 60 * 1000;

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */
const round2 = (v: number) => Math.round(v * 100) / 100;
const isOrderKey = (v: string): v is OrderKey => v in ORDER_DELIVERY_TYPES;
const clean = (v: unknown) => {
    const s = String(v ?? "").trim();
    return s === "" || s.toUpperCase() === "NULL" ? "" : s;
};

/* "9", "9.00", "9%", "9.00 %", " 9,00% " -> number ; "NULL", "" or no digits -> null
   Everything except digits, a decimal point and a minus sign is ignored. */
const parseLossPercent = (v: unknown): number | null => {
    const s = String(v ?? "").replace(/,/g, ".").replace(/[^0-9.\-]/g, "");
    if (!s) return null;
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
};

const parseYmd = (s: unknown): Date | null => {
    if (typeof s !== "string" || !DATE_RE.test(s)) return null;
    const d = new Date(`${s}T00:00:00.000Z`);
    return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s ? null : d;
};

const addDays = (d: Date, n: number) => new Date(d.getTime() + n * 86400000);
const monthKeyOf = (d: Date) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
const toMonthOption = (key: string): MonthOption => {
    const [y, m] = key.split("-");
    return { key, label: `${MON[Number(m) - 1]}'${y!.slice(2)}` };
};
const monthsFromSet = (set: Set<string>): MonthOption[] =>
    Array.from(set).sort((a, b) => b.localeCompare(a)).map(toMonthOption);

const monthsCache = new Map<string, { at: number; list: MonthOption[] }>();

type Parsed =
    | { ok: false; message: string }
    | { ok: true; and: any[]; hasDateFilter: boolean };

const parseFilters = (req: Request): Parsed => {
    const fromRaw = req.query.fromDate;
    const toRaw = req.query.toDate;
    const monthsRaw = req.query.months;

    const fromDate = fromRaw ? parseYmd(fromRaw) : null;
    const toDate = toRaw ? parseYmd(toRaw) : null;

    if (fromRaw && !fromDate) return { ok: false, message: "fromDate must be YYYY-MM-DD" };
    if (toRaw && !toDate) return { ok: false, message: "toDate must be YYYY-MM-DD" };
    if (fromDate && toDate && fromDate > toDate) return { ok: false, message: "fromDate is after toDate" };

    const monthKeys = (typeof monthsRaw === "string" ? monthsRaw.split(",") : [])
        .map((m) => m.trim()).filter(Boolean);

    if (monthKeys.some((m) => !MONTH_RE.test(m))) {
        return { ok: false, message: "months must be YYYY-MM,YYYY-MM" };
    }

    const and: any[] = [];
    if (fromDate) and.push({ deliveryDate: { gte: fromDate } });
    if (toDate) and.push({ deliveryDate: { lt: addDays(toDate, 1) } });
    if (monthKeys.length) {
        and.push({
            OR: monthKeys.map((k) => {
                const [y, m] = k.split("-").map(Number);
                return {
                    deliveryDate: {
                        gte: new Date(Date.UTC(y!, m! - 1, 1)),
                        lt: new Date(Date.UTC(y!, m!, 1)),
                    },
                };
            }),
        });
    }
    return { ok: true, and, hasDateFilter: and.length > 0 };
};

const loadAllMonths = async (cacheKey: string, orderTypes: string[], types: string[]) => {
    const cached = monthsCache.get(cacheKey);
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.list;

    const all = await prisma.workOrder.findMany({
        where: {
            orderType: { in: orderTypes },
            compositions: { some: { deliveries: { some: { deliveryType: { in: types } } } } },
        } as any,
        select: {
            compositions: {
                select: {
                    deliveries: {
                        where: { deliveryType: { in: types } } as any,
                        select: { deliveryDate: true },
                    },
                },
            },
        },
    });
    const set = new Set<string>();
    for (const wo of all) {
        for (const comp of wo.compositions) {
            for (const d of comp.deliveries) {
                if (d.deliveryDate) set.add(monthKeyOf(new Date(d.deliveryDate)));
            }
        }
    }
    const list = monthsFromSet(set);
    monthsCache.set(cacheKey, { at: Date.now(), list });
    return list;
};

/* ------------------------------------------------------------------ */
/* Existing Logic                                                      */
/* ------------------------------------------------------------------ */
type DrillLevel = "buyer" | "job" | "color";

interface DrillRow {
    name: string;
    color: string;
    composition: string;
    styleNo: string;
    dyeingFinish: number;
    aopFinish: number;
    totalFinish: number;
    styles: Set<string>;
}

const finishBreakdown = async (
    res: Response,
    factory: string,
    buyer: string,
    job: string,
    and: any[],
    hasDateFilter: boolean
) => {
    const wantedFactory = normName(factory);
    if (!FINISH_KEEP_SET.has(wantedFactory)) {
        return res.status(400).json({ success: false, message: "Unknown garments factory" });
    }
    if (job && !buyer) {
        return res.status(400).json({ success: false, message: "buyer is required when job is given" });
    }

    const level: DrillLevel = job ? "color" : buyer ? "job" : "buyer";
    const wantedBuyer = normName(buyer);

    const finishTypes: string[] = FINISH_SOURCES.map((s) => s.deliveryType);
    const orderTypes: string[] = FINISH_SOURCES.map((s) => s.orderType);
    const deliveryWhere: any = { deliveryType: { in: finishTypes }, ...(hasDateFilter ? { AND: and } : {}) };

    const woWhere: any = {
        orderType: { in: orderTypes },
        compositions: { some: { deliveries: { some: deliveryWhere } } },
    };
    if (job && job !== UNKNOWN_JOB) woWhere.jobNo = job;

    const data: any[] = await prisma.workOrder.findMany({
        where: woWhere,
        select: {
            orderType: true,
            jobNo: true,
            styleNo: true,
            styleRequirement: { select: { buyerName: true } },
            compositions: {
                select: {
                    color: true,
                    composition: true,
                    deliveries: {
                        where: deliveryWhere,
                        select: {
                            deliveryType: true,
                            deliveryQty: true,
                            [DELIVERY_TO_FACTORY_FIELD]: true,
                        },
                    },
                },
            },
        },
    } as any);

    const groups = new Map<string, DrillRow>();

    for (const wo of data) {
        const buyerName = clean(wo.styleRequirement?.buyerName) || UNKNOWN_BUYER;
        const jobNo = clean(wo.jobNo) || UNKNOWN_JOB;

        if (level !== "buyer" && normName(buyerName) !== wantedBuyer) continue;
        if (level === "color" && normName(jobNo) !== normName(job)) continue;

        for (const comp of wo.compositions) {
            const color = clean(comp.color) || "-";
            const composition = clean(comp.composition) || "-";

            for (const d of comp.deliveries) {
                const src = FINISH_SOURCES.find(
                    (s) => s.orderType === wo.orderType && s.deliveryType === String(d.deliveryType)
                );
                if (!src) continue;
                if (normName(d[DELIVERY_TO_FACTORY_FIELD]) !== wantedFactory) continue;

                let key: string;
                let name: string;
                if (level === "buyer") {
                    key = normName(buyerName);
                    name = buyerName;
                } else if (level === "job") {
                    key = normName(jobNo);
                    name = jobNo;
                } else {
                    key = `${normName(color)}|${normName(composition)}`;
                    name = color;
                }

                let g = groups.get(key);
                if (!g) {
                    g = {
                        name, color, composition, styleNo: "",
                        dyeingFinish: 0, aopFinish: 0, totalFinish: 0, styles: new Set(),
                    };
                    groups.set(key, g);
                }
                const qty = Number(d.deliveryQty) || 0;
                if (src.orderType === "dyeingOrder") g.dyeingFinish += qty;
                else g.aopFinish += qty;
                g.totalFinish += qty;

                const style = clean(wo.styleNo);
                if (style) g.styles.add(style);
            }
        }
    }

    const rows = Array.from(groups.values())
        .map((g) => ({
            name: g.name, color: g.color, composition: g.composition,
            styleNo: Array.from(g.styles).join(", "),
            dyeingFinish: round2(g.dyeingFinish),
            aopFinish: round2(g.aopFinish),
            totalFinish: round2(g.dyeingFinish + g.aopFinish),
        }))
        .sort((a, b) => a.name.localeCompare(b.name) || a.composition.localeCompare(b.composition));

    const totals = {
        dyeingFinish: round2(rows.reduce((s, r) => s + r.dyeingFinish, 0)),
        aopFinish: round2(rows.reduce((s, r) => s + r.aopFinish, 0)),
        totalFinish: round2(rows.reduce((s, r) => s + r.totalFinish, 0)),
    };

    return res.status(200).json({
        success: true, level, factoryName: factory, buyer: buyer || null, job: job || null,
        count: rows.length, totals, data: rows,
    });
};

const finishFabricStock = async (req: Request, res: Response) => {
    const parsed = parseFilters(req);
    if (!parsed.ok) return res.status(400).json({ success: false, message: parsed.message });
    const { and, hasDateFilter } = parsed;

    const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
    const factoryParam = str(req.query.factory);
    if (factoryParam) {
        return finishBreakdown(res, factoryParam, str(req.query.buyer), str(req.query.job), and, hasDateFilter);
    }

    const finishTypes: string[] = FINISH_SOURCES.map((s) => s.deliveryType);
    const orderTypes: string[] = FINISH_SOURCES.map((s) => s.orderType);
    const deliveryWhere: any = { deliveryType: { in: finishTypes }, ...(hasDateFilter ? { AND: and } : {}) };

    const data: any[] = await prisma.workOrder.findMany({
        where: {
            orderType: { in: orderTypes },
            compositions: { some: { deliveries: { some: deliveryWhere } } },
        } as any,
        select: {
            orderType: true,
            compositions: {
                select: {
                    deliveries: {
                        where: deliveryWhere,
                        select: {
                            deliveryType: true,
                            deliveryQty: true,
                            deliveryDate: true,
                            [DELIVERY_TO_FACTORY_FIELD]: true,
                        },
                    },
                },
            },
        },
    } as any);

    const factories = new Map<string, { factoryName: string; totals: Map<string, number> }>();
    const monthSet = new Set<string>();

    for (const wo of data) {
        for (const comp of wo.compositions) {
            for (const d of comp.deliveries) {
                const src = FINISH_SOURCES.find(
                    (s) => s.orderType === wo.orderType && s.deliveryType === String(d.deliveryType)
                );
                if (!src) continue;

                if (d.deliveryDate) monthSet.add(monthKeyOf(new Date(d.deliveryDate)));

                const toName = String(d[DELIVERY_TO_FACTORY_FIELD] ?? "").trim();
                const fKey = normName(toName);
                if (!FINISH_KEEP_SET.has(fKey)) continue;

                let entry = factories.get(fKey);
                if (!entry) {
                    entry = { factoryName: toName, totals: new Map() };
                    factories.set(fKey, entry);
                }
                entry.totals.set(src.label, (entry.totals.get(src.label) || 0) + (Number(d.deliveryQty) || 0));
            }
        }
    }

    const result: FactoryStockResponse[] = Array.from(factories.values())
        .map((f) => ({
            factoryName: f.factoryName,
            deliveryTypeWiseTotal: Array.from(f.totals, ([deliveryType, totalQty]) => ({
                deliveryType,
                totalQty: round2(totalQty),
            })),
        }))
        .sort((a, b) => a.factoryName.localeCompare(b.factoryName));

    let months: MonthOption[];
    if (!hasDateFilter) {
        months = monthsFromSet(monthSet);
        monthsCache.set(FINISH_KEY, { at: Date.now(), list: months });
    } else {
        months = await loadAllMonths(FINISH_KEY, orderTypes, finishTypes);
    }

    return res.status(200).json({ success: true, count: result.length, months, data: result });
};

/* ------------------------------------------------------------------ */
/* FACTORY PIVOT DATA SOURCE                                           */
/* ------------------------------------------------------------------ */
export const getFactoryPivotData = async (req: Request, res: Response) => {
    try {
        const rawFactory = req.query.factory as string;
        // Accept orderType to prioritize Work Order factoryName
        const rawOrderType = req.query.orderType as string;

        if (!rawFactory) {
            return res.status(400).json({ success: false, message: "Factory name is required" });
        }

        const normalizedFactory = rawFactory.trim();
        const isValidOrderType = rawOrderType && isOrderKey(rawOrderType);

        // Exact (case-insensitive) factory match
        const factoryEq = { equals: normalizedFactory, mode: "insensitive" as const };

        const parsed = parseFilters(req);
        if (!parsed.ok) return res.status(400).json({ success: false, message: parsed.message });
        const { and, hasDateFilter } = parsed;

        // Define delivery types by category
        const STOCK_RECEIPT_TYPES = [
            "Grey Received", "Finish Received", "AOP Finish Fabric Rcvd",
            "Received From Aop", "Grey Fabric Received",
        ];

        const DYEING_ORDER_TYPES = ORDER_DELIVERY_TYPES.dyeingOrder;
        const AOP_ORDER_TYPES = ORDER_DELIVERY_TYPES.aopOrder;
        const YARN_DYE_ORDER_TYPES = ORDER_DELIVERY_TYPES.yarnDyeingOrder;

        const ALL_DELIVERY_TYPES = [
            ...STOCK_RECEIPT_TYPES, ...DYEING_ORDER_TYPES, ...AOP_ORDER_TYPES, ...YARN_DYE_ORDER_TYPES,
            "Yarn Delivery", "Yarn Return", "Sent For Aop", "Return From Aop",
            "Yarn Delivery For Yarn Dye", "Yarn Return From Yarn Dye", "Yarn Received From Yarn Dye",
        ];

        // Build dynamic where clause based on context
        let deliveryWhere: any = {
            deliveryType: { in: ALL_DELIVERY_TYPES },
            ...(hasDateFilter ? { AND: and } : {}),
        };

        if (isValidOrderType) {
            // Coming from Knitting/Dyeing/AOP/YD tab:
            // filter deliveries strictly by that process type's delivery types
            const specificTypes = ORDER_DELIVERY_TYPES[rawOrderType as OrderKey];
            deliveryWhere.deliveryType = { in: specificTypes };
        } else {
            // Original logic for Finish Fabric / Stock tabs
            deliveryWhere.OR = [
                {
                    AND: [
                        { deliveryType: { in: STOCK_RECEIPT_TYPES } },
                        { toFactory: factoryEq },
                    ],
                },
                {
                    AND: [
                        { deliveryType: { in: [...DYEING_ORDER_TYPES, ...AOP_ORDER_TYPES, ...YARN_DYE_ORDER_TYPES] } },
                        { toFactory: factoryEq },
                    ],
                },
                {
                    AND: [
                        { deliveryType: { notIn: [...STOCK_RECEIPT_TYPES, ...DYEING_ORDER_TYPES, ...AOP_ORDER_TYPES, ...YARN_DYE_ORDER_TYPES] } },
                        {
                            OR: [
                                { toFactory: factoryEq },
                                { fromFactory: factoryEq },
                            ],
                        },
                    ],
                },
            ];
        }

        // Main Query
        const deliveries = await getRedisCached(`party-stock:factory-pivot:${JSON.stringify({ factory: normalizedFactory.toLowerCase(), orderType: rawOrderType || "all", fromDate: req.query.fromDate || "", toDate: req.query.toDate || "", months: req.query.months || "" })}`, () => prisma.deliveries.findMany({
            where: {
                ...deliveryWhere,
                // If a specific order type is selected, ensure the parent Work Order matches the factory
                ...(isValidOrderType ? {
                    composition: {
                        workOrder: {
                            factoryName: factoryEq,
                            orderType: rawOrderType, // Double check the WO type matches
                        },
                    },
                } : {
                    // Fallback for non-specific tabs: match delivery factories directly
                    OR: [
                        { toFactory: factoryEq },
                        { fromFactory: factoryEq },
                    ],
                }),
            },
            select: {
                id: true, challanNo: true, deliveryDate: true, deliveryMonth: true,
                deliveryType: true, deliveryQty: true, toFactory: true, fromFactory: true, batchNo: true,
                composition: {
                    select: {
                        id: true, color: true, composition: true, lotNo: true, yarnCount: true,
                        machineDia: true, orderQty: true, workOrderQty: true,
                        // style requirement row: finish required, additional and process loss all live here
                        styleRequirementRow: {
                            select: {
                                id: true,
                                additional: true,
                                finishRequiredQty: true,
                                processLoss: true,
                            },
                        },
                        workOrder: {
                            select: {
                                id: true, workOrderNo: true, orderType: true, jobNo: true,
                                styleNo: true, factoryName: true,
                                styleRequirement: { select: { id: true, buyerName: true, poNo: true } },
                            },
                        },
                    },
                },
            },
            orderBy: { deliveryDate: "desc" },
        }), 8);

        console.log(`🔍 Found ${deliveries.length} deliveries for factory: "${normalizedFactory}" (${rawOrderType || "all"})`);

        const flatData: any[] = [];

        for (const del of deliveries) {
            const comp = del.composition;
            const wo = comp?.workOrder;
            const sr = wo?.styleRequirement;
            const row = comp?.styleRequirementRow;

            // Style requirement row quantities. null = this delivery has no style row,
            // so the pivot ignores it (instead of counting a fake 0).
            const finishRequiredQty = row ? Number(row.finishRequiredQty) || 0 : null;
            const additionalQty = row ? Number(row.additional) || 0 : null; // 0 when the job has no additional
            const processLoss = row ? parseLossPercent(row.processLoss) : null; // percent, e.g. 9 = 9%

            // Yarn Required Qty = (Finish Required Qty + Additional) x (1 + Process Loss %)
            // e.g. (14,408 + 0) x 1.09 = 15,704.72
            const yarnRequiredQty =
                row === null || row === undefined
                    ? null
                    : round2(((finishRequiredQty ?? 0) + (additionalQty ?? 0)) * (1 + (processLoss ?? 0) / 100));

            flatData.push({
                _ids: {
                    sr: sr?.id ?? null,
                    row: row?.id ?? null, // style requirement row id
                    comp: comp?.id ?? null,
                    wo: wo?.id ?? null,
                    del: del.id,
                },
                challanNo: del.challanNo || "-", deliveryDate: del.deliveryDate, deliveryMonth: del.deliveryMonth || "N/A",
                workOrderNo: wo?.workOrderNo || "-", orderType: wo?.orderType || "-", jobNo: wo?.jobNo || "-",
                styleNo: wo?.styleNo || "-", buyerName: sr?.buyerName || "Unknown Buyer", poNo: sr?.poNo || "-",
                factoryName: wo?.factoryName || del.toFactory || del.fromFactory || "-",
                toFactory: del.toFactory || "-", fromFactory: del.fromFactory || "-",
                color: comp?.color || "-", composition: comp?.composition || "-", lotNo: comp?.lotNo || "-",
                yarnCount: comp?.yarnCount || "-", machineDia: comp?.machineDia || "-",
                deliveryType: del.deliveryType, batchNo: del.batchNo || "-",
                deliveryQty: Number(del.deliveryQty) || 0,
                workOrderQty: Number(comp?.workOrderQty) || 0,
                orderQty: Number(comp?.orderQty) || 0,

                additionalQty,
                finishRequiredQty,
                processLoss,
                yarnRequiredQty,
            });
        }

        console.log(`✅ Returning ${flatData.length} pivot records`);
        return res.status(200).json({ success: true, count: flatData.length, data: flatData });

    } catch (error) {
        console.error("❌ Error in getFactoryPivotData:", error);
        return res.status(500).json({
            success: false, message: "Internal Server Error",
            error: error instanceof Error ? error.message : "Unknown error",
        });
    }
};

/* ------------------------------------------------------------------ */
/* Main Controller                                                     */
/* ------------------------------------------------------------------ */
export const partyWiseStock = async (req: Request, res: Response) => {
    try {
        const orderType = String(req.params.orderType || "");

        if (orderType === FINISH_KEY) return await finishFabricStock(req, res);

        if (!isOrderKey(orderType)) {
            return res.status(400).json({
                success: false,
                message: `Invalid orderType. Use one of: ${[...Object.keys(ORDER_DELIVERY_TYPES), FINISH_KEY].join(", ")}`,
            });
        }

        const parsed = parseFilters(req);
        if (!parsed.ok) return res.status(400).json({ success: false, message: parsed.message });
        const { and, hasDateFilter } = parsed;

        const types = ORDER_DELIVERY_TYPES[orderType];
        const deliveryWhere: any = { deliveryType: { in: types }, ...(hasDateFilter ? { AND: and } : {}) };

        const data = await getRedisCached(`party-stock:factory-summary:${JSON.stringify({ orderType, fromDate: req.query.fromDate || "", toDate: req.query.toDate || "", months: req.query.months || "" })}`, () => prisma.workOrder.findMany({
            where: {
                orderType,
                compositions: { some: { deliveries: { some: deliveryWhere } } },
            },
            select: {
                factoryName: true,
                compositions: {
                    select: {
                        deliveries: {
                            where: deliveryWhere,
                            select: {
                                deliveryType: true,
                                deliveryQty: true,
                                deliveryDate: true,
                            },
                        },
                    },
                },
            },
        }), 8);

        const factories = new Map<string, { factoryName: string; totals: Map<string, number> }>();
        const monthSet = new Set<string>();

        for (const wo of data) {
            const factoryName = (wo.factoryName || "").trim() || "Unknown Factory";
            const fKey = factoryName.toLowerCase();

            let entry = factories.get(fKey);
            if (!entry) {
                entry = { factoryName, totals: new Map() };
                factories.set(fKey, entry);
            }

            for (const comp of wo.compositions) {
                for (const d of comp.deliveries) {
                    const type = d.deliveryType as unknown as string;
                    const qty = Number(d.deliveryQty) || 0;
                    entry.totals.set(type, (entry.totals.get(type) || 0) + qty);

                    if (d.deliveryDate) monthSet.add(monthKeyOf(new Date(d.deliveryDate)));
                }
            }
        }

        const result: FactoryStockResponse[] = Array.from(factories.values())
            .map((f) => ({
                factoryName: f.factoryName,
                deliveryTypeWiseTotal: Array.from(f.totals, ([deliveryType, totalQty]) => ({
                    deliveryType,
                    totalQty: round2(totalQty),
                })),
            }))
            .sort((a, b) => a.factoryName.localeCompare(b.factoryName));

        let months: MonthOption[];
        if (!hasDateFilter) {
            months = monthsFromSet(monthSet);
            monthsCache.set(orderType, { at: Date.now(), list: months });
        } else {
            months = await loadAllMonths(orderType, [orderType], types);
        }

        return res.status(200).json({
            success: true,
            count: result.length,
            months,
            data: result,
        });
    } catch (error) {
        console.error("Error in partyWiseStock:", error);
        return res.status(500).json({
            success: false,
            message: "Internal Server Error",
            error: error instanceof Error ? error.message : "Unknown error",
        });
    }
};