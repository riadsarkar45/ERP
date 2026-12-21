import { Request, Response } from "express";
import prisma from "../../database/prismaClient/prisma";

const FACTORIES = ["act", "atl", "mango", "sm"];

type Change = {
  factory: string;
  month: string;
  particular: string;
  amount?: number | null;
  remarks?: string;
};

const isValid = (c: Change) =>
  FACTORIES.includes(c?.factory) &&
  /^\d{4}-(0[1-9]|1[0-2])$/.test(c.month) &&
  /^[a-z_]+$/.test(c.particular) &&
  (c.amount === undefined || c.amount === null || Number.isFinite(c.amount)) &&
  (c.remarks === undefined || typeof c.remarks === "string");

const keyOf = (r: { factory: string; month: string; particular: string }) =>
  `${r.factory}|${r.month}|${r.particular}`;

export const saveProfitLoss = async (req: Request, res: Response) => {
  const changes: Change[] = req.body?.changes;

  if (!Array.isArray(changes) || !changes.length || !changes.every(isValid)) {
    return res.status(400).json({ message: "Invalid payload" });
  }

  const userId = (req as any).user?.id?.toString() ?? null;

  try {
    // one query for all the old values
    const existing = await prisma.profitLossEntry.findMany({
      where: {
        OR: changes.map(({ factory, month, particular }) => ({
          factory,
          month,
          particular,
        })),
      },
    });

    const oldRows = new Map(existing.map((row) => [keyOf(row), row]));

    await prisma.$transaction(
      changes.map((change) => {
        const { factory, month, particular, amount, remarks } = change;
        const old = oldRows.get(keyOf(change));
        const cleanRemarks =
          remarks === undefined ? undefined : remarks.trim() || null;

        const history = {
          create: {
            oldAmount: old?.amount ?? null,
            newAmount: amount === undefined ? old?.amount ?? null : amount,
            oldRemarks: old?.remarks ?? null,
            newRemarks:
              cleanRemarks === undefined ? old?.remarks ?? null : cleanRemarks,
            changedById: userId,
          },
        };

        const updateData = {
          ...(amount !== undefined ? { amount } : {}),
          ...(cleanRemarks !== undefined ? { remarks: cleanRemarks } : {}),
          updatedById: userId,
        };

        const createData = {
          ...(amount !== undefined ? { amount } : {}),
          ...(cleanRemarks !== undefined ? { remarks: cleanRemarks } : {}),
          updatedById: userId,
        };

        return prisma.profitLossEntry.upsert({
          where: {
            factory_month_particular: { factory, month, particular },
          },
          update: { ...updateData, history },
          create: { factory, month, particular, ...createData, history },
        });
      })
    );

    return res.json({ message: "Saved", count: changes.length });
  } catch (error) {
    console.error("saveProfitLoss:", error);
    return res.status(500).json({ message: "Could not save the changes" });
  }
};

export const getProfitLoss = async (_req: Request, res: Response) => {
  try {
    const rows = await prisma.profitLossEntry.findMany();

    const cells: Record<string, number> = {};
    const remarks: Record<string, string> = {};

    for (const row of rows) {
      if (row.amount !== null) cells[keyOf(row)] = Number(row.amount);
      if (row.remarks) remarks[keyOf(row)] = row.remarks;
    }

    return res.json({ cells, remarks });
  } catch (error) {
    console.error("getProfitLoss:", error);
    return res.status(500).json({ message: "Could not load the data" });
  }
};