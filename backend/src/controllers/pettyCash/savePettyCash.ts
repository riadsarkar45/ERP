import type { Request, Response } from "express"
import { Prisma } from "@prisma/client"
import prisma from "../../database/prismaClient/prisma"
import { parseSavePayload } from "./pettyCashShared"

const MAX_ATTEMPTS = 2

export const savePettyCashReport = async (req: Request, res: Response) => {
    const parsed = parseSavePayload(req.body)

    if (!parsed.ok) {
        return res.status(400).json({
            success: false,
            message: parsed.message,
        })
    }

    const { factory, reportDate, openingBalance, cashRows, expenseRows } =
        parsed.data

    // Only the fields that were sent are written.
    // Child rows are always ADDED; existing rows of that day are never deleted.
    const writeData = {
        ...(openingBalance !== undefined && { openingBalance }),
        ...(cashRows.length > 0 && { cashReceived: { create: cashRows } }),
        ...(expenseRows.length > 0 && { expenses: { create: expenseRows } }),
    }

    try {
        let result = null

        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
            try {
                // One atomic query: create the day, or add to the existing day.
                result = await prisma.pettyCashReport.upsert({
                    where: { factory_date: { factory, date: reportDate } },
                    create: { factory, date: reportDate, ...writeData },
                    update: writeData,
                    include: { cashReceived: true, expenses: true },
                })

                break
            } catch (error) {
                // Two saves for the same factory + day at the same moment:
                // the second attempt finds the row and updates it.
                const isRace =
                    error instanceof Prisma.PrismaClientKnownRequestError &&
                    error.code === 'P2002'

                if (!isRace || attempt === MAX_ATTEMPTS) throw error
            }
        }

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