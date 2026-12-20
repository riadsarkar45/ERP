export const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/

// remark column holds: {"headId":"h1","text":"..."}
export const encodeRemark = (headId: string, text: string) =>
    JSON.stringify({ headId, text })

// every remark of a head starts with this exact text
export const remarkPrefix = (headId: string) =>
    `{"headId":${JSON.stringify(headId)},`

export const decodeRemark = (raw: string): { headId: string; text: string } | null => {
    try {
        const parsed = JSON.parse(raw)

        if (
            parsed &&
            typeof parsed.headId === "string" &&
            typeof parsed.text === "string"
        ) {
            return { headId: parsed.headId, text: parsed.text }
        }
    } catch {
        // not one of ours
    }

    return null
}