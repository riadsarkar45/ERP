import type { Request, Response } from "express";
import prisma from "../../database/prismaClient/prisma";

interface TrailingRowInput {
    styleRequirementRowId: number | string;
    fabricIssueCuttingDept?: number | string;
    actualCuttingQty?: number | string;
    cuttingToSewingInput?: number | string;
    physicalFound?: number | string;
    sewingInputQty?: number | string;
    sewingOutputQty?: number | string;
    finishInputQty?: number | string;
    finishOutputQty?: number | string;
    packingInputQty?: number | string;
    packingOutputQty?: number | string;
    shippedQty?: number | string;
    physicalFoundLeftOver?: number | string;
    sentForEmbellishment?: number | string;
    receivedFromEmbellishment?: number | string;
    manufacturingUnite?: string | null;
    cadConsumption?: number | string;
    plannedCuttingQty?: number | string;
    plannedLeftOverQty?: number | string;
    aGradeLeftover?: string | null;
    bGradeLeftover?: string | null;
    intactFabricKg?: string | null;
    note?: string | null;
    remarks?: string | null;
}

const REQUIRED_NUMERIC_KEYS = [
    "fabricIssueCuttingDept",
    "actualCuttingQty",
    "cuttingToSewingInput",
    "physicalFound",
    "sewingInputQty",
    "sewingOutputQty",
    "finishInputQty",
    "finishOutputQty",
    "packingInputQty",
    "packingOutputQty",
    "shippedQty",
    "physicalFoundLeftOver",
] as const;

const OPTIONAL_NUMERIC_KEYS = [
    "sentForEmbellishment",
    "receivedFromEmbellishment",
] as const;

const FORMULA_NUMERIC_KEYS = [
    "cadConsumption",
    "plannedCuttingQty",
    "plannedLeftOverQty",
] as const;

const STRING_KEYS = [
    "manufacturingUnite",
    "aGradeLeftover",
    "bGradeLeftover",
    "intactFabricKg",
] as const;

const toNumber = (raw: unknown): number | null => {
    if (raw === "" || raw == null) return 0;
    const num = Math.round(Number(raw));
    return Number.isNaN(num) ? null : num;
};

const toStringOrNull = (raw: unknown): string | null => {
    if (raw == null) return null;
    return String(raw).trim();
};

export const styleReconciliation = async (req: Request, res: Response) => {
    try {
        const { jobNo } = req.params as { jobNo: string };
        const userId = req.user?.userId;
        if (!jobNo || !userId) {
            console.log(jobNo, userId);
            return res.status(400).json({ message: "jobNo is required" });
        }

        const job = await prisma.styleRequirement.findFirst({
            where: { jobNo },
            select: {
                id: true,
                rows: { select: { id: true } },
            },
        });

        if (!job) {
            return res.status(404).json({ message: `No style requirement found for jobNo "${jobNo}"` });
        }

        const validRowIds = new Set(job.rows.map((r) => r.id));

        const { rows, dateOfReconciliation } = req.body as {
            rows: TrailingRowInput[];
            dateOfReconciliation?: string | null;
        };

        console.log(req.body, "req body");

        if (!Array.isArray(rows) || rows.length === 0) {
            return res.status(400).json({ message: "rows array is required and cannot be empty" });
        }

        const submittedBy = userId;
        const prepared: Array<{ styleRequirementRowId: number; data: Record<string, number | string | null> }> = [];

        for (const row of rows) {
            const rowId = Number(row.styleRequirementRowId);
            if (!Number.isFinite(rowId) || !validRowIds.has(rowId)) {
                continue;
            }

            const data: Record<string, number | string | null> = {};

            for (const key of REQUIRED_NUMERIC_KEYS) {
                const num = toNumber(row[key]);
                if (num !== null) data[key] = num;
            }

            for (const key of [...OPTIONAL_NUMERIC_KEYS, ...FORMULA_NUMERIC_KEYS]) {
                if (row[key] === undefined) continue;
                const num = toNumber(row[key]);
                if (num !== null) data[key] = num;
            }

            for (const key of STRING_KEYS) {
                if (row[key] === undefined) continue;
                data[key] = toStringOrNull(row[key]);
            }

            // frontend sends `remarks`, the Prisma column is `note`
            if (row.remarks !== undefined) {
                data.note = toStringOrNull(row.remarks);
            }

            prepared.push({ styleRequirementRowId: rowId, data });
        }

        if (prepared.length === 0) {
            return res.status(400).json({ message: "No valid rows to save for this job" });
        }

        const transactionOperations: any[] = prepared.map(({ styleRequirementRowId, data }) =>
            prisma.reconciliationData.upsert({
                where: { styleRequirementRowId },
                update: { ...data, submittedBy, submittedDate: new Date() } as any,
                create: { ...data, submittedBy, submittedDate: new Date(), styleRequirementRowId } as any,
            })
        );

        const results = await prisma.$transaction(transactionOperations);

        if (dateOfReconciliation) {
            await prisma.styleRequirement.update({
                where: { id: job.id },
                data: {
                    dateOfReconciliation: new Date(dateOfReconciliation),
                },
            });
        }

        return res.status(200).json({ message: "Reconciliation data saved", data: results });
    } catch (err) {
        console.error("styleReconciliation error:", err);
        return res.status(500).json({ message: "Failed to save reconciliation data" });
    }
};