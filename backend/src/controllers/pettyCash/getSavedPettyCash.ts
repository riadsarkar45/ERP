import type { Request, Response } from "express"
import prisma from "../../database/prismaClient/prisma"
import { isFactoryKey } from "./pettyCashShared"

type PettyCashRecord = {
    id: string
    date: string
    type: 'OPENING' | 'CASH' | 'EXPENSE'
    head: string
    amount: number
    comments: string
}

export const savedPettyCash = async (req: Request, res: Response) => {
    try {
        const factory = req.query.factory

        if (!isFactoryKey(factory)) {
            return res.status(400).json({
                success: false,
                message: 'A valid factory is required.',
            })
        }

        // All days are returned on purpose: the page needs earlier days
        // to calculate each day's opening balance.
        const reports = await prisma.pettyCashReport.findMany({
            where: { factory },
            orderBy: { date: 'asc' },
            select: {
                id: true,
                date: true,
                openingBalance: true,
                cashReceived: {
                    orderBy: { id: 'asc' },
                    select: { id: true, amount: true, comments: true },
                },
                expenses: {
                    orderBy: { id: 'asc' },
                    select: { id: true, head: true, amount: true, comments: true },
                },
            },
        })

        const records: PettyCashRecord[] = []

        for (const report of reports) {
            const date = report.date.toISOString().slice(0, 10)

            if (report.openingBalance !== null) {
                records.push({
                    id: `o-${report.id}`,
                    date,
                    type: 'OPENING',
                    head: '',
                    amount: Number(report.openingBalance),
                    comments: '',
                })
            }

            for (const item of report.cashReceived) {
                records.push({
                    id: `c-${item.id}`,
                    date,
                    type: 'CASH',
                    head: '',
                    amount: Number(item.amount),
                    comments: item.comments ?? '',
                })
            }

            for (const item of report.expenses) {
                records.push({
                    id: `e-${item.id}`,
                    date,
                    type: 'EXPENSE',
                    head: item.head,
                    amount: Number(item.amount),
                    comments: item.comments ?? '',
                })
            }
        }

        res.set('Cache-Control', 'no-store')

        return res.status(200).json({
            success: true,
            data: { records },
        })
    } catch (error) {
        console.error('Get Petty Cash Error:', error)

        return res.status(500).json({
            success: false,
            message: 'Failed to load petty cash records.',
        })
    }
}