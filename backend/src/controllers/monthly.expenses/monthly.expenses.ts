import type { Request, Response } from "express"
import { Prisma } from "@prisma/client"
import prisma from "../../database/prismaClient/prisma"
import { isFactoryKey } from "../pettyCash/pettyCashShared"
import { MONTH_RE, encodeRemark, remarkPrefix } from "./monthlyExpensesShared"

const MAX_ITEMS = 300
const MAX_AMOUNT = 999_999_999_999

type AmountItem = { id: string; label: string; amount: number | null }
type RemarkItem = { id: string; remark: string }

const isObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v)

const cleanId = (v: unknown) => {
    const id = typeof v === "string" ? v.trim() : ""
    return id && id.length <= 100 ? id : null
}

// POST /api/save-monthly-expenses
// body: { factory, month, amounts: [{id,label,amount|null}], remarks: [{id,remark}] }
// amount null = delete that saved amount, remark "" = delete that remark
export const saveMonthlyExpenses = async (req: Request, res: Response) => {
    try {
        const body = req.body

        if (!isObject(body)) {
            return res.status(400).json({ success: false, message: "Invalid request." })
        }

        const { factory, month } = body

        if (!isFactoryKey(factory)) {
            return res.status(400).json({ success: false, message: "Invalid factory." })
        }

        if (typeof month !== "string" || !MONTH_RE.test(month)) {
            return res
                .status(400)
                .json({ success: false, message: "month must be in YYYY-MM format." })
        }

        const rawAmounts = body.amounts ?? []
        const rawRemarks = body.remarks ?? []

        if (!Array.isArray(rawAmounts) || !Array.isArray(rawRemarks)) {
            return res
                .status(400)
                .json({ success: false, message: "amounts and remarks must be arrays." })
        }

        if (rawAmounts.length > MAX_ITEMS || rawRemarks.length > MAX_ITEMS) {
            return res.status(400).json({ success: false, message: "Too many items." })
        }

        const amounts = new Map<string, AmountItem>()

        for (const item of rawAmounts) {
            const id = isObject(item) ? cleanId(item.id) : null

            if (!isObject(item) || !id) {
                return res.status(400).json({ success: false, message: "Invalid amount item." })
            }

            let amount: number | null = null

            if (item.amount !== null && item.amount !== undefined && item.amount !== "") {
                const n = Number(item.amount)

                if (!Number.isFinite(n) || Math.abs(n) > MAX_AMOUNT) {
                    return res
                        .status(400)
                        .json({ success: false, message: `Invalid amount for ${id}.` })
                }

                amount = Math.round(n * 100) / 100
            }

            const label = String(item.label ?? "").trim().slice(0, 200) || id

            amounts.set(id, { id, label, amount })
        }

        const remarks = new Map<string, RemarkItem>()

        for (const item of rawRemarks) {
            const id = isObject(item) ? cleanId(item.id) : null

            if (!isObject(item) || !id) {
                return res.status(400).json({ success: false, message: "Invalid remark item." })
            }

            const remark = String(item.remark ?? "").trim()

            if (remark.length > 500) {
                return res.status(400).json({ success: false, message: "Remark is too long." })
            }

            remarks.set(id, { id, remark })
        }

        if (amounts.size === 0 && remarks.size === 0) {
            return res.status(400).json({ success: false, message: "Nothing to save." })
        }

        // 1. the month row (created if missing)
        let expenseId = 0

        for (let attempt = 1; attempt <= 2; attempt += 1) {
            try {
                const row = await prisma.factoryMonthlyExpense.upsert({
                    where: { factory_month: { factory, month } },
                    create: { factory, month },
                    update: {},
                    select: { id: true },
                })

                expenseId = row.id
                break
            } catch (error) {
                const race =
                    error instanceof Prisma.PrismaClientKnownRequestError &&
                    error.code === "P2002"

                if (!race || attempt === 2) throw error
            }
        }

        // 2. every write in one batch (no 5 second transaction timeout)
        const writes: Prisma.PrismaPromise<unknown>[] = []

        for (const item of amounts.values()) {
            if (item.amount === null) {
                writes.push(
                    prisma.factoryMonthlyExpenseAmount.deleteMany({
                        where: { expenseId, headId: item.id },
                    }),
                )
            } else {
                writes.push(
                    prisma.factoryMonthlyExpenseAmount.upsert({
                        where: { expenseId_headId: { expenseId, headId: item.id } },
                        create: {
                            expenseId,
                            headId: item.id,
                            label: item.label,
                            amount: item.amount,
                        },
                        update: { label: item.label, amount: item.amount },
                    }),
                )
            }
        }

        for (const item of remarks.values()) {
            // remove the old remark of this head (any month of this factory)
            writes.push(
                prisma.factoryMonthlyExpenseRemark.deleteMany({
                    where: {
                        expense: { factory },
                        remark: { startsWith: remarkPrefix(item.id) },
                    },
                }),
            )

            if (item.remark !== "") {
                writes.push(
                    prisma.factoryMonthlyExpenseRemark.create({
                        data: { expenseId, remark: encodeRemark(item.id, item.remark) },
                    }),
                )
            }
        }

        await prisma.$transaction(writes)

        return res.status(200).json({ success: true, message: "Saved successfully." })
    } catch (error) {
        console.error("saveMonthlyExpenses error:", error)

        return res
            .status(500)
            .json({ success: false, message: "Failed to save monthly expenses." })
    }
}