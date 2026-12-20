export const FACTORY_KEYS = ['act', 'atl', 'mango', 'sm'] as const

export type FactoryKey = (typeof FACTORY_KEYS)[number]

export const isFactoryKey = (value: unknown): value is FactoryKey =>
    typeof value === 'string' &&
    (FACTORY_KEYS as readonly string[]).includes(value)

// ---------- limits ----------

const MAX_ROWS = 200
const MAX_HEAD_LENGTH = 100
const MAX_COMMENT_LENGTH = 500
const MAX_AMOUNT = 999_999_999_999 // fits Decimal(14, 2)

// ---------- types ----------

export type CashRow = { amount: number; comments: string | null }
export type ExpenseRow = { head: string; amount: number; comments: string | null }

export type SavePettyCashInput = {
    factory: FactoryKey
    date: string
    reportDate: Date
    openingBalance?: number | undefined
    cashRows: CashRow[]
    expenseRows: ExpenseRow[]
}

type ParseResult =
    | { ok: true; data: SavePettyCashInput }
    | { ok: false; message: string }

// ---------- helpers ----------

const fail = (message: string): ParseResult => ({ ok: false, message })

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value)

const round2 = (value: number) => Math.round(value * 100) / 100

export const normalizeHead = (value: unknown) =>
    String(value ?? '').replace(/\s+/g, ' ').trim().toUpperCase()

const parseAmount = (value: unknown): number | null => {
    if (value === '' || value === null || value === undefined) return null

    const n = Number(value)

    if (!Number.isFinite(n) || n <= 0 || n > MAX_AMOUNT) return null

    return round2(n)
}

const parseComments = (value: unknown): string | null => {
    if (value === null || value === undefined) return null

    const text = String(value).trim()

    return text === '' ? null : text
}

// Accepts only real calendar dates in YYYY-MM-DD format.
export const parseDateOnly = (value: unknown): Date | null => {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        return null
    }

    const parsed = new Date(`${value}T00:00:00.000Z`)

    if (Number.isNaN(parsed.getTime())) return null

    // rejects dates like 2026-02-31 that JS silently rolls over
    return parsed.toISOString().slice(0, 10) === value ? parsed : null
}

// ---------- main parser ----------

const ALLOWED_FIELDS = [
    'factory',
    'date',
    'openingBalance',
    'cashReceived',
    'expenses',
]

export const parseSavePayload = (body: unknown): ParseResult => {
    if (!isPlainObject(body)) return fail('Invalid request body.')

    const unknownFields = Object.keys(body).filter(
        (key) => !ALLOWED_FIELDS.includes(key),
    )

    if (unknownFields.length > 0) {
        return fail(`Unknown fields: ${unknownFields.join(', ')}.`)
    }

    const { factory, date } = body

    if (!isFactoryKey(factory)) return fail('A valid factory is required.')

    const reportDate = parseDateOnly(date)

    if (!reportDate) return fail('A valid date (YYYY-MM-DD) is required.')

    // ----- opening balance (optional, 0 is allowed) -----
    let openingBalance: number | undefined

    if ('openingBalance' in body) {
        const n = Number(body.openingBalance)

        if (!Number.isFinite(n) || n < 0 || n > MAX_AMOUNT) {
            return fail('Invalid opening balance.')
        }

        openingBalance = round2(n)
    }

    // ----- cash received -----
    const rawCash = body.cashReceived ?? []

    if (!Array.isArray(rawCash)) return fail('cashReceived must be an array.')
    if (rawCash.length > MAX_ROWS) return fail(`Too many cash rows (max ${MAX_ROWS}).`)

    const cashRows: CashRow[] = []

    for (let i = 0; i < rawCash.length; i += 1) {
        const item = rawCash[i]

        if (!isPlainObject(item)) return fail(`Cash row ${i + 1} is invalid.`)

        const amount = parseAmount(item.amount)

        if (amount === null) return fail(`Cash row ${i + 1}: enter a valid amount.`)

        const comments = parseComments(item.comments)

        if (comments && comments.length > MAX_COMMENT_LENGTH) {
            return fail(`Cash row ${i + 1}: comment is too long.`)
        }

        cashRows.push({ amount, comments })
    }

    // ----- expenses -----
    const rawExpenses = body.expenses ?? []

    if (!Array.isArray(rawExpenses)) return fail('expenses must be an array.')
    if (rawExpenses.length > MAX_ROWS) return fail(`Too many expense rows (max ${MAX_ROWS}).`)

    const expenseRows: ExpenseRow[] = []

    for (let i = 0; i < rawExpenses.length; i += 1) {
        const item = rawExpenses[i]

        if (!isPlainObject(item)) return fail(`Expense row ${i + 1} is invalid.`)

        const head = normalizeHead(item.head)

        if (!head) return fail(`Expense row ${i + 1}: enter the expense name.`)

        if (head.length > MAX_HEAD_LENGTH) {
            return fail(`Expense row ${i + 1}: expense name is too long.`)
        }

        const amount = parseAmount(item.amount)

        if (amount === null) return fail(`Expense row ${i + 1}: enter a valid amount.`)

        const comments = parseComments(item.comments)

        if (comments && comments.length > MAX_COMMENT_LENGTH) {
            return fail(`Expense row ${i + 1}: comment is too long.`)
        }

        expenseRows.push({ head, amount, comments })
    }

    if (
        openingBalance === undefined &&
        cashRows.length === 0 &&
        expenseRows.length === 0
    ) {
        return fail('Nothing to save.')
    }

    return {
        ok: true,
        data: {
            factory,
            date: date as string,
            reportDate,
            openingBalance,
            cashRows,
            expenseRows,
        },
    }
}