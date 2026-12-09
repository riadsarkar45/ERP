
import type { Request, Response } from "express";
import prisma from "../../database/prismaClient/prisma";

export const savePettyCashReport = async (req: Request, res: Response) => {
    try {
        const { date, ...payload } = req.body

        if (!date) {
            return res.status(400).json({
                message: 'Date is required.',
            })
        }

        const reportDate = new Date(`${date}T00:00:00.000Z`)

        if (Number.isNaN(reportDate.getTime())) {
            return res.status(400).json({
                message: 'Invalid date.',
            })
        }

        const allowedFields = [
            'openingBalance',
            'cashReceived',
            'expenses',
        ]

        const invalidFields = Object.keys(payload).filter(
            (key) => !allowedFields.includes(key),
        )

        if (invalidFields.length > 0) {
            return res.status(400).json({
                message: 'Invalid payload fields.',
                fields: invalidFields,
            })
        }

        if (
            'cashReceived' in payload &&
            !Array.isArray(payload.cashReceived)
        ) {
            return res.status(400).json({
                message: 'cashReceived must be an array.',
            })
        }

        if (
            'expenses' in payload &&
            !Array.isArray(payload.expenses)
        ) {
            return res.status(400).json({
                message: 'expenses must be an array.',
            })
        }

        const result = await prisma.$transaction(async (tx) => {
            const existing = await tx.pettyCashReport.findUnique({
                where: { date: reportDate },
                select: { id: true },
            })

            const updateData: Record<string, any> = {}

            if ('openingBalance' in payload) {
                updateData.openingBalance = payload.openingBalance
            }

            if ('cashReceived' in payload) {
                updateData.cashReceived = {
                    deleteMany: {},
                    create: payload.cashReceived.map((item: { amount: number; comments: string | null }) => ({
                        amount: item.amount,
                        comments: item.comments || null,
                    })),
                }
            }

            if ('expenses' in payload) {
                updateData.expenses = {
                    deleteMany: {},
                    create: payload.expenses.map((item: { head: string; amount: number; comments: string | null }) => ({
                        head: item.head,
                        amount: item.amount,
                        comments: item.comments || null,
                    })),
                }
            }

            if (existing) {
                return tx.pettyCashReport.update({
                    where: { id: existing.id },
                    data: updateData,
                    include: {
                        cashReceived: true,
                        expenses: true,
                    },
                })
            }

            return tx.pettyCashReport.create({
                data: {
                    date: reportDate,
                    ...updateData,
                },
                include: {
                    cashReceived: true,
                    expenses: true,
                },
            })
        })

        return res.status(200).json({
            success: true,
            message: 'Petty cash report saved successfully.',
            data: result,
        })
    } catch (error) {
        console.error('Save Petty Cash Report Error:', error)

        return res.status(500).json({
            success: false,
            message: 'Failed to save petty cash report.',
        })
    }
}
