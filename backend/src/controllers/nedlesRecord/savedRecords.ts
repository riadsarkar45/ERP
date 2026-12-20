import type { Request, Response } from "express"
import prisma from "../../database/prismaClient/prisma"

// --------------------------------------------------
// GET /get-saved-records
//
// Returns everything that was saved by saveNeedleRecords, in the exact
// shape the frontend store uses:
//
//   { success: true, count: 123, cells: { 'sm|2026-12|DB-11': 590, ... } }
//
// Optional query params (all optional):
//   ?factory=sm          only one factory
//   ?from=2026-01        months >= from   (YYYY-MM)
//   ?to=2026-12          months <= to     (YYYY-MM)
// --------------------------------------------------

export const getSavedRecords = async (req: Request, res: Response) => {
    try {
        const factory = typeof req.query.factory === "string" ? req.query.factory : ""
        const from = typeof req.query.from === "string" ? req.query.from : ""
        const to = typeof req.query.to === "string" ? req.query.to : ""

        const rows = await prisma.needleUsage.findMany({
            where: {
                ...(factory ? { factory } : {}),
                ...(from || to
                    ? {
                          month: {
                              ...(from ? { gte: from } : {}),
                              ...(to ? { lte: to } : {}),
                          },
                      }
                    : {}),
            },
            select: {
                factory: true,
                month: true,
                needleCode: true,
                quantity: true,
            },
        })

        // { 'factory|YYYY-MM|NEEDLE-CODE': quantity }
        const cells: Record<string, number> = {}

        rows.forEach((row) => {
            cells[`${row.factory}|${row.month}|${row.needleCode}`] = row.quantity
        })

        return res.status(200).json({
            success: true,
            count: rows.length,
            cells,
        })
    } catch (error) {
        console.error("getSavedRecords error:", error)

        return res.status(500).json({
            success: false,
            message: "Failed to load saved needle records.",
        })
    }
}