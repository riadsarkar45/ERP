import type { Request, Response } from "express";
import prisma from "../../database/prismaClient/prisma";
import { getRedisCached } from "../../utils/redisReadCache";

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

// (orderType, deliveryType) pairs pushed down to the DB so we never fetch rows we'd discard in JS
const FINISH_PAIR_FILTER = FINISH_SOURCES.map((s) => ({
    deliveryType: s.deliveryType,
    composition: { workOrder: { orderType: s.orderType } },
}));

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
const REDIS_TTL = 8; // same value the original code passed to getRedisCached

// Pivot constants (hoisted: built once, not on every request)
const STOCK_RECEIPT_TYPES = [
    "Grey Received", "Finish Received", "AOP Finish Fabric Rcvd",
    "Received From Aop", "Grey Fabric Received",
];
const ALL_PIVOT_DELIVERY_TYPES = Array.from(new Set([
    ...STOCK_RECEIPT_TYPES,
    ...ORDER_DELIVERY_TYPES.dyeingOrder,
    ...ORDER_DELIVERY_TYPES.aopOrder,
    ...ORDER_DELIVERY_TYPES.yarnDyeingOrder,
    "Yarn Delivery", "Yarn Return", "Sent For Aop", "Return From Aop",
    "Yarn Delivery For Yarn Dye", "Yarn Return From Yarn Dye", "Yarn Received From Yarn Dye",
]));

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

const filterKey = (req: Request) =>
    JSON.stringify({
        fromDate: req.query.fromDate || "",
        toDate: req.query.toDate || "",
        months: req.query.months || "",
    });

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

const monthsCache = new Map<string, { at: number; promise: Promise<MonthOption[]> }>();

const loadMonths = (cacheKey: string, where: any): Promise<MonthOption[]> => {
    const cached = monthsCache.get(cacheKey);
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.promise;

    const promise = (prisma.deliveries as any)
        .groupBy({ by: ["deliveryDate"], where })
        .then((rows: { deliveryDate: Date | null }[]) => {
            const set = new Set<string>();
            for (const r of rows) {
                if (r.deliveryDate) set.add(monthKeyOf(new Date(r.deliveryDate)));
            }
            return monthsFromSet(set);
        }) as Promise<MonthOption[]>;

    monthsCache.set(cacheKey, { at: Date.now(), promise });
    promise.catch(() => monthsCache.delete(cacheKey)); // never cache a failure
    return promise;
};

const loadFinishMonths = () => loadMonths(FINISH_KEY, { OR: FINISH_PAIR_FILTER });

const loadOrderMonths = (orderType: OrderKey) =>
    loadMonths(orderType, {
        deliveryType: { in: ORDER_DELIVERY_TYPES[orderType] },
        composition: { workOrder: { orderType } },
    });

type DrillLevel = "buyer" | "job" | "color";

interface DrillRow {
    name: string;
    color: string;
    composition: string;
    dyeingFinish: number;
    aopFinish: number;
    styles: Set<string>;
}

const finishBreakdown = async (
    res: Response,
    factory: string,
    buyer: string,
    job: string,
    and: any[]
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
    const wantedJob = normName(job);

    const cacheKey = `party-stock:finish-breakdown:v2:${JSON.stringify({ factory: wantedFactory, buyer: wantedBuyer, job: wantedJob })}:${JSON.stringify(and)}`;

    const payload = await getRedisCached(cacheKey, async () => {
        const jobFilter =
            job && job !== UNKNOWN_JOB ? [{ composition: { workOrder: { jobNo: job } } }] : [];

        // One flat query on deliveries: only the (orderType, deliveryType) pairs we need,
        // no nested workOrder -> compositions -> deliveries tree to walk afterwards.
        const deliveries: any[] = await prisma.deliveries.findMany({
            where: { AND: [...and, ...jobFilter, { OR: FINISH_PAIR_FILTER }] } as any,
            select: {
                deliveryType: true,
                deliveryQty: true,
                [DELIVERY_TO_FACTORY_FIELD]: true,
                composition: {
                    select: {
                        color: true,
                        composition: true,
                        workOrder: {
                            select: {
                                orderType: true,
                                jobNo: true,
                                styleNo: true,
                                styleRequirement: { select: { buyerName: true } },
                            },
                        },
                    },
                },
            },
        } as any);

        const groups = new Map<string, DrillRow>();

        for (const d of deliveries) {
            if (normName(d[DELIVERY_TO_FACTORY_FIELD]) !== wantedFactory) continue;

            const comp = d.composition;
            const wo = comp?.workOrder;
            if (!wo) continue;

            const isDyeing = wo.orderType === "dyeingOrder" && d.deliveryType === "Finish Received";
            const isAop = wo.orderType === "aopOrder" && d.deliveryType === "AOP Finish Fabric Rcvd";
            if (!isDyeing && !isAop) continue;

            const buyerName = clean(wo.styleRequirement?.buyerName) || UNKNOWN_BUYER;
            const jobNo = clean(wo.jobNo) || UNKNOWN_JOB;

            if (level !== "buyer" && normName(buyerName) !== wantedBuyer) continue;
            if (level === "color" && normName(jobNo) !== wantedJob) continue;

            const color = clean(comp.color) || "-";
            const composition = clean(comp.composition) || "-";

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
                g = { name, color, composition, dyeingFinish: 0, aopFinish: 0, styles: new Set() };
                groups.set(key, g);
            }
            const qty = Number(d.deliveryQty) || 0;
            if (isDyeing) g.dyeingFinish += qty;
            else g.aopFinish += qty;

            const style = clean(wo.styleNo);
            if (style) g.styles.add(style);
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

        let dyeingFinish = 0, aopFinish = 0, totalFinish = 0;
        for (const r of rows) {
            dyeingFinish += r.dyeingFinish;
            aopFinish += r.aopFinish;
            totalFinish += r.totalFinish;
        }

        return {
            rows,
            totals: {
                dyeingFinish: round2(dyeingFinish),
                aopFinish: round2(aopFinish),
                totalFinish: round2(totalFinish),
            },
        };
    }, REDIS_TTL);

    return res.status(200).json({
        success: true, level, factoryName: factory, buyer: buyer || null, job: job || null,
        count: payload.rows.length, totals: payload.totals, data: payload.rows,
    });
};

const finishFabricStock = async (req: Request, res: Response) => {
    const parsed = parseFilters(req);
    if (!parsed.ok) return res.status(400).json({ success: false, message: parsed.message });
    const { and } = parsed;

    const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
    const factoryParam = str(req.query.factory);
    if (factoryParam) {
        return finishBreakdown(res, factoryParam, str(req.query.buyer), str(req.query.job), and);
    }

    // Months query runs in parallel with the main query and has its own 5 min cache
    const monthsPromise = loadFinishMonths();

    const result = await getRedisCached(`party-stock:finish-summary:v2:${filterKey(req)}`, async () => {
        const deliveries: any[] = await prisma.deliveries.findMany({
            where: { AND: [...and, { OR: FINISH_PAIR_FILTER }] } as any,
            select: {
                deliveryType: true,
                deliveryQty: true,
                [DELIVERY_TO_FACTORY_FIELD]: true,
                composition: { select: { workOrder: { select: { orderType: true } } } },
            },
        } as any);

        const factories = new Map<string, { factoryName: string; totals: Map<string, number> }>();

        for (const d of deliveries) {
            const orderType = d.composition?.workOrder?.orderType;
            const src = FINISH_SOURCES.find(
                (s) => s.orderType === orderType && s.deliveryType === String(d.deliveryType)
            );
            if (!src) continue;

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

        return Array.from(factories.values())
            .map((f): FactoryStockResponse => ({
                factoryName: f.factoryName,
                deliveryTypeWiseTotal: Array.from(f.totals, ([deliveryType, totalQty]) => ({
                    deliveryType,
                    totalQty: round2(totalQty),
                })),
            }))
            .sort((a, b) => a.factoryName.localeCompare(b.factoryName));
    }, REDIS_TTL);

    const months = await monthsPromise;
    return res.status(200).json({ success: true, count: result.length, months, data: result });
};

export const getFactoryPivotData = async (req: Request, res: Response) => {
    try {
        const rawFactory = req.query.factory as string;
        // Accept orderType to prioritize Work Order factoryName
        const rawOrderType = req.query.orderType as string;

        if (!rawFactory) {
            return res.status(400).json({ success: false, message: "Factory name is required" });
        }

        const normalizedFactory = rawFactory.trim();
        const validOrderType: OrderKey | null =
            rawOrderType && isOrderKey(rawOrderType) ? rawOrderType : null;

        const parsed = parseFilters(req);
        if (!parsed.ok) return res.status(400).json({ success: false, message: parsed.message });
        const { and, hasDateFilter } = parsed;

        // Exact (case-insensitive) factory match
        const factoryEq = { equals: normalizedFactory, mode: "insensitive" as const };

        // NOTE: the original also built a larger deliveryWhere.OR for the non-specific case,
        const where: any = {
            deliveryType: { in: validOrderType ? ORDER_DELIVERY_TYPES[validOrderType] : ALL_PIVOT_DELIVERY_TYPES },
            ...(hasDateFilter ? { AND: and } : {}),
            ...(validOrderType
                ? {
                    // Specific tab: parent Work Order must match the factory and the order type
                    composition: {
                        workOrder: { factoryName: factoryEq, orderType: validOrderType },
                    },
                }
                : {
                    OR: [{ toFactory: factoryEq }, { fromFactory: factoryEq }],
                }),
        };

        const cacheKey = `party-stock:factory-pivot:v2:${JSON.stringify({
            factory: normalizedFactory.toLowerCase(),
            orderType: rawOrderType || "all",
        })}:${filterKey(req)}`;

        // The cache now holds the finished rows, so cache hits skip the mapping work as well
        const flatData = await getRedisCached(cacheKey, async () => {
            const deliveries = await prisma.deliveries.findMany({
                where,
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
            } as any);

            return (deliveries as any[]).map((del) => {
                const comp = del.composition;
                const wo = comp?.workOrder;
                const sr = wo?.styleRequirement;
                const row = comp?.styleRequirementRow;

                // null = this delivery has no style row, so the pivot ignores it (instead of counting a fake 0).
                const finishRequiredQty = row ? Number(row.finishRequiredQty) || 0 : null;
                const additionalQty = row ? Number(row.additional) || 0 : null;
                const processLoss = row ? parseLossPercent(row.processLoss) : null; // percent, e.g. 9 = 9%

                const yarnRequiredQty = row
                    ? round2(((finishRequiredQty ?? 0) + (additionalQty ?? 0)) * (1 + (processLoss ?? 0) / 100))
                    : null;

                return {
                    _ids: {
                        sr: sr?.id ?? null,
                        row: row?.id ?? null,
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
                };
            });
        }, REDIS_TTL);

        return res.status(200).json({ success: true, count: flatData.length, data: flatData });
    } catch (error) {
        console.error("Error in getFactoryPivotData:", error);
        return res.status(500).json({
            success: false, message: "Internal Server Error",
            error: error instanceof Error ? error.message : "Unknown error",
        });
    }
};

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

        // Months query runs in parallel with the main query
        const monthsPromise = loadOrderMonths(orderType);

        const result = await getRedisCached(`party-stock:factory-summary:v2:${orderType}:${filterKey(req)}`, async () => {
            // Flat query on deliveries (was workOrder -> compositions -> deliveries)
            const deliveries: any[] = await prisma.deliveries.findMany({
                where: {
                    deliveryType: { in: types },
                    ...(hasDateFilter ? { AND: and } : {}),
                    composition: { workOrder: { orderType } },
                } as any,
                select: {
                    deliveryType: true,
                    deliveryQty: true,
                    composition: { select: { workOrder: { select: { factoryName: true } } } },
                },
            } as any);

            const factories = new Map<string, { factoryName: string; totals: Map<string, number> }>();

            for (const d of deliveries) {
                const factoryName = (d.composition?.workOrder?.factoryName || "").trim() || "Unknown Factory";
                const fKey = factoryName.toLowerCase();

                let entry = factories.get(fKey);
                if (!entry) {
                    entry = { factoryName, totals: new Map() };
                    factories.set(fKey, entry);
                }
                const type = String(d.deliveryType);
                entry.totals.set(type, (entry.totals.get(type) || 0) + (Number(d.deliveryQty) || 0));
            }

            return Array.from(factories.values())
                .map((f): FactoryStockResponse => ({
                    factoryName: f.factoryName,
                    deliveryTypeWiseTotal: Array.from(f.totals, ([deliveryType, totalQty]) => ({
                        deliveryType,
                        totalQty: round2(totalQty),
                    })),
                }))
                .sort((a, b) => a.factoryName.localeCompare(b.factoryName));
        }, REDIS_TTL);

        const months = await monthsPromise;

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