import type { Request, Response } from "express";
import prisma from "../../database/prismaClient/prisma";

const ALLOWED_TYPES = ["DRAFT", "ALL", "HOLD", "SAVED", "APPROVED", "REJECTED"];
const LIST_FIELDS = ["style", "buyer", "item"];

const detailSelect = {
    id: true,
    section: true,
    fieldName: true,
    oldValue: true,
    newValue: true,
    item: true,
};

export const getStyles = async (req: Request, res: Response) => {
    try {
        const { costingType, id } = req.params as { costingType: string; id?: string };

        if (!costingType || !ALLOWED_TYPES.includes(costingType)) {
            return res.status(400).json({ error: "Invalid costing type." });
        }

        let styleId: number | undefined;
        if (id !== undefined) {
            styleId = Number(id);
            if (!Number.isInteger(styleId) || styleId <= 0) {
                return res.status(400).json({ error: "Invalid id." });
            }
        }

        const where = {
            ...(costingType !== "ALL" ? { status: costingType } : {}),
            ...(styleId ? { id: styleId } : {}),
        };

        if (styleId) {
            const style = await prisma.styleCosting.findFirst({
                where,
                select: {
                    id: true,
                    status: true,
                    holdReason: true,
                    createdAt: true,
                    updatedAt: true,
                    editDetails: { select: detailSelect, orderBy: { id: "asc" } },
                    accessoryDetails: { select: detailSelect, orderBy: { id: "asc" } },
                },
            });

            if (!style) return res.status(404).json({ error: "Style not found." });
            return res.status(200).json({ success: true, data: style });
        }

        const styles = await prisma.styleCosting.findMany({
            where,
            select: {
                id: true,
                status: true,
                updatedAt: true,
                createdAt: true,
                editDetails: {
                    where: { section: "Order details", fieldName: { in: LIST_FIELDS } },
                    select: { id: true, fieldName: true, newValue: true },
                    orderBy: { id: "asc" }, // later edits overwrite earlier ones below
                },
            },
            orderBy: { updatedAt: "desc" },
        });

        const data = styles.map(({ editDetails, ...style }) => {
            const latest: Record<string, string> = {};
            editDetails.forEach((d: any) => {
                latest[d.fieldName] = d.newValue ?? "";
            });
            return {
                ...style,
                style: latest.style ?? "",
                buyer: latest.buyer ?? "",
                item: latest.item ?? "",
            };
        });

        return res.status(200).json({ success: true, count: data.length, data });
    } catch (error) {
        console.error("Get styles error:", error);
        return res.status(500).json({ error: "Internal server error." });
    }
};