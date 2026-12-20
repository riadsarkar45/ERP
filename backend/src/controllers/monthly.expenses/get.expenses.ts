import type { Request, Response } from "express"
import prisma from "../../database/prismaClient/prisma"
import { MONTH_RE, decodeRemark } from "./monthlyExpensesShared"

// GET /api/get-monthly-expenses?factory=atl&month=2026-10   (both optional)
export const getMonthlyExpenses = async (req: Request, res: Response) => {
    try {
        const factory =
            typeof req.query.factory === "string" ? req.query.factory.trim() : ""
        const month =
            typeof req.query.month === "string" ? req.query.month.trim() : ""

        if (month && !MONTH_RE.test(month)) {
            return res
                .status(400)
                .json({ success: false, message: "month must be in YYYY-MM format." })
        }

        const [expenses, remarkRows] = await Promise.all([
            prisma.factoryMonthlyExpense.findMany({
                where: {
                    ...(factory && { factory }),
                    ...(month && { month }),
                },
                select: {
                    factory: true,
                    month: true,
                    amounts: { select: { headId: true, label: true, amount: true } },
                },
            }),
            prisma.factoryMonthlyExpenseRemark.findMany({
                where: { expense: { ...(factory && { factory }) } },
                orderBy: { id: "asc" }, // newest is read last, so it wins
                select: {
                    remark: true,
                    expense: { select: { factory: true } },
                },
            }),
        ])

        // "factory|month|headId" -> amount
        const cells: Record<string, number> = {}
        const heads = new Map<string, string>()

        for (const expense of expenses) {
            for (const a of expense.amounts) {
                cells[`${expense.factory}|${expense.month}|${a.headId}`] = Number(a.amount)

                if (!a.headId.startsWith("@")) heads.set(a.headId, a.label)
            }
        }

        // "factory|headId" -> remark
        const remarks: Record<string, string> = {}

        for (const row of remarkRows) {
            const decoded = decodeRemark(row.remark)

            if (decoded) {
                remarks[`${row.expense.factory}|${decoded.headId}`] = decoded.text
            }
        }

        res.set("Cache-Control", "no-store")

        return res.status(200).json({
            success: true,
            cells,
            remarks,
            heads: Array.from(heads, ([id, label]) => ({ id, name: label })),
        })
    } catch (error) {
        console.error("getMonthlyExpenses error:", error)

        return res
            .status(500)
            .json({ success: false, message: "Failed to load monthly expenses." })
    }
}