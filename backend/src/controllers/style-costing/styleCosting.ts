import type { Request, Response } from "express";
import prisma from "../../database/prismaClient/prisma";

interface EditedField {
    section: string;
    field: string;
    oldValue: unknown;
    newValue: unknown;
    item?: unknown;
}

const ALLOWED_STATUSES = ["DRAFT", "HOLD", "SAVED", "APPROVED", "REJECTED"];
const ACCESSORIES_SECTION = "Trims and accessories";

// Row objects (item added / item removed) are stored as JSON text.
const toText = (value: unknown): string => {
    if (value === null || value === undefined) return "";
    if (typeof value === "object") return JSON.stringify(value);
    return String(value);
};

const itemText = (item: unknown): string | null => {
    if (item === null || item === undefined || item === "") return null;
    return typeof item === "string" ? item : JSON.stringify(item);
};

export const getStyleCosting = async (req: Request, res: Response) => {
    try {
        const {
            id = null,
            status,
            holdReason = null,
            editedFields = [],
        } = req.body ?? {};

        if (typeof status !== "string" || !ALLOWED_STATUSES.includes(status)) {
            return res.status(400).json({ error: "Invalid costing status." });
        }

        if (id !== null && (typeof id !== "number" || !Number.isInteger(id))) {
            return res.status(400).json({ error: "Invalid costing id." });
        }

        if (
            status === "HOLD" &&
            (typeof holdReason !== "string" || !holdReason.trim())
        ) {
            return res
                .status(400)
                .json({ error: "Hold reason is required when status is HOLD." });
        }

        if (!Array.isArray(editedFields)) {
            return res.status(400).json({ error: "editedFields must be an array." });
        }

        if (status === "HOLD" && editedFields.length > 0) {
            return res.status(400).json({
                error: "Edited fields should not be provided when status is HOLD.",
            });
        }

        const detailRows: EditedField[] = [];
        const accessoryRows: EditedField[] = [];

        for (const entry of editedFields) {
            if (!entry || typeof entry !== "object") {
                return res
                    .status(400)
                    .json({ error: "Each edited field must be an object." });
            }

            const { section, field, oldValue, newValue, item } = entry as EditedField;

            if (!section || !field) {
                return res
                    .status(400)
                    .json({ error: "Each edited field must have section and field." });
            }

            if (oldValue === undefined || newValue === undefined) {
                return res
                    .status(400)
                    .json({ error: "Each edited field must have oldValue and newValue." });
            }

            if (newValue === oldValue) {
                return res
                    .status(400)
                    .json({ error: "New value cannot be the same as old value." });
            }

            const row: EditedField = { section, field, oldValue, newValue, item };

            if (section === ACCESSORIES_SECTION) {
                accessoryRows.push(row);
            } else {
                // "Order details" and every other cost section
                detailRows.push(row);
            }
        }

        const result = await prisma.$transaction(async (tx) => {
            // 1. Create the costing on first save, update it on later saves
            let costingId: number;

            if (id === null) {
                const created = await tx.styleCosting.create({
                    data: {
                        status,
                        holdReason: status === "HOLD" ? holdReason.trim() : null,
                    },
                });
                costingId = created.id;
            } else {
                const existing = await tx.styleCosting.findUnique({
                    where: { id },
                    select: { id: true },
                });
                if (!existing) {
                    return null;
                }
                await tx.styleCosting.update({
                    where: { id },
                    data: {
                        status,
                        holdReason: status === "HOLD" ? holdReason.trim() : null,
                    },
                });
                costingId = id;
            }

            // 2. Log the edits, each row tied to this costing
            if (detailRows.length > 0) {
                await tx.styleCostingDetails.createMany({
                    data: detailRows.map((f) => ({
                        styleCostingId: costingId,
                        section: f.section,
                        fieldName: f.field,
                        item: itemText(f.item),
                        oldValue: toText(f.oldValue),
                        newValue: toText(f.newValue),
                    })),
                });
            }

            if (accessoryRows.length > 0) {
                await tx.styleCostingAccessoriesDetails.createMany({
                    data: accessoryRows.map((f) => ({
                        styleCostingId: costingId,
                        section: f.section,
                        fieldName: f.field,
                        item: itemText(f.item),
                        oldValue: toText(f.oldValue),
                        newValue: toText(f.newValue),
                    })),
                });
            }

            return costingId;
        });

        if (result === null) {
            return res.status(404).json({ error: "Costing not found." });
        }

        return res.status(200).json({
            message: "Style costing processed successfully.",
            id: result,
            status,
        });
    } catch (error) {
        console.error("Style costing error:", error);
        return res.status(500).json({ error: "Something went wrong." });
    }
};