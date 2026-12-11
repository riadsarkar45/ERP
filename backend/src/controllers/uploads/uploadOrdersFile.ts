import ExcelJS from "exceljs";
import type { Request, Response } from "express";
import { randomUUID } from "crypto";

// ── Existing Helpers ──────────────────────────────────────────────
import { uploadDataFromFile } from "../../helpers/uploadStyleReqData/uploadFileData";
import { uploadKWODataFromFile } from "../../helpers/uploadStyleReqData/uploadWorkOrder";
import { uploadAOWDataFromFile } from "../../helpers/uploadStyleReqData/uploadawoOrder";
import { uploadDYEINGDataFromFile } from "../../helpers/uploadStyleReqData/uploadDyeingOrder";
import { uploadAopDeliveryDataFromFile, type AOPDeliveryParsedRow } from "../../helpers/uploadStyleReqData/uploadawoDeliveres";
import { uploadYarnGreyRcvdDataFromFile, type YarnGreyRcvdParsedRow } from "../../helpers/uploadStyleReqData/uploadYarnDevData";
import { uploadDyeingGreyDeliveryDataFromFile, type DyeingGreyDeliveryParsedRow } from "../../helpers/uploadStyleReqData/uploadDyeingGreyDev";
import { uploadYarnAndYdStockData, YarnStockParsedRow, YdStockParsedRow } from "../../helpers/uploadStyleReqData/uploadYarnAndStock";
import { uploadFixAssetSummaryDataFromFile, type FixAssetSummaryParsedRow } from "../../helpers/uploadStyleReqData/upload.fix.assets";

// ── Type Definitions ──────────────────────────────────────────────
interface MulterFile {
    fieldname: string;
    originalname: string;
    encoding: string;
    mimetype: string;
    size: number;
    destination: string;
    filename: string;
    path: string;
    buffer: Buffer;
    stream?: NodeJS.ReadableStream;
}

type MulterRequest = Request & {
    file?: MulterFile;
    user?: {
        userId: number;
        workingStation: string;
    };
};
interface ParsedRow {
    salesContractNo: string; buyer: string; jobNo: string; poNo: string; style: string;
    color: string; composition: string; finishDia: string; orderQty: number;
    finishFabricRequired: number; processLoss: number; additional: number;
}

interface StyleReqColumnIndices {
    salesContractNo: number; buyer: number; jobNo: number; poNo: number; style: number;
    color: number; composition: number; finishDia: number; orderQty: number;
    finishFabricRequired: number; processLoss: number; additional: number;
}

interface KWOParsedRow {
    workOrderDate: string; workOrderNo: string; month: string; salesContractNo: string; buyer: string;
    jobNo: string; poNo: string; style: string; color: string; composition: string;
    knittingFactoryName: string; knittingWorkOrderQty: number; knittingPricePerKg: number;
}

interface AWOParsedRow {
    workOrderDate: string; workOrderNo: string; month: string; salesContractNo: string; buyer: string;
    jobNo: string; poNo: string; style: string; color: string; composition: string;
    awoFactoryName: string; awoWorkOrderQty: number; awoPricePerKg: number; fabricReturnFromAop: number;
}

interface AWOColumnIndices {
    workOrderDate: number; workOrderNo: number; month: number; salesContractNo: number; buyer: number;
    jobNo: number; poNo: number; style: number; color: number; composition: number;
    awoFactoryName: number; awoWorkOrderQty: number; awoPricePerKg: number; fabricReturnFromAop: number;
}

interface DWOColumnIndices {
    workOrderDate: number; workOrderNo: number; month: number; salesContractNo: number; buyer: number;
    jobNo: number; poNo: number; style: number; color: number; composition: number;
    dwoFactoryName: number; dwoWorkOrderQty: number; dwoPricePerKg: number;
}

interface DWOParsedRow {
    workOrderDate: string; workOrderNo: string; month: string; salesContractNo: string; buyer: string;
    jobNo: string; poNo: string; style: string; color: string; composition: string;
    dwoFactoryName: string; dwoWorkOrderQty: number; dwoPricePerKg: number;
}

interface KWOColumnIndices {
    workOrderDate: number; workOrderNo: number; month: number; salesContractNo: number; buyer: number;
    jobNo: number; poNo: number; style: number; color: number; composition: number;
    knittingFactoryName: number; knittingWorkOrderQty: number; knittingPricePerKg: number;
}

interface AOPDeliveryColumnIndices {
    challanDate: number; challanNo: number; month: number; salesContractNo: number; buyer: number;
    jobNo: number; poNo: number; style: number; color: number; composition: number;
    deliveryForAop: number; afterAopFabricRcvd: number; aopFinishFabricRcvp: number;
    aopReceivedFromFactoryName: number; aopFabricDeliveryFactoryNameSM: number;
    aopFinishFabricRcvd: number; fabricReturnFromAop: number;
}

interface YarnStockColumnIndices {
    supplierName: number; count: number; composition: number; lotNo: number; physicalBalanceQty: number;
    piNo: number; lcNo: number;
}

interface YdStockColumnIndices {
    count: number; composition: number; buyer: number; jobNo: number; styleNo: number;
    color: number; dyedYarnLot: number; yarnDyedStock: number;
}

interface FixAssetSummaryColumnIndices {
    source: number;
    assetType: number;
    category: number;
    description: number;
    assetCode: number;
    openingQty: number;
    additionsQty: number;
    disposedQty: number;
    sentQty: number;
    receivedQty: number;
    carryingQty: number;
    amount: number;
    remarks: number;
}

// ── Helpers ───────────────────────────────────────────────────────
const parseDateValue = (val: unknown): Date | null => {
    if (val instanceof Date) return val;
    if (typeof val === "string") {
        const d = new Date(val);
        return isNaN(d.getTime()) ? null : d;
    }
    if (typeof val === "number" && val > 25569) {
        return new Date(Math.round((val - 25569) * 86400 * 1000));
    }
    return null;
};

const getCellValue = (row: unknown[], index: number): unknown => {
    if (!Array.isArray(row) || index < 0 || index >= row.length) return null;
    return row[index];
};

const asString = (val: unknown): string => {
    if (val === null || val === undefined) return "";
    if (typeof val === "string") return val.trim();
    if (val instanceof Date) return val.toISOString().split("T")[0] ?? "";
    if (typeof val === "object" && val !== null) {
        const obj = val as { richText?: { text?: string }[]; text?: string | number | boolean; result?: string | number | boolean };
        if (obj.richText && Array.isArray(obj.richText)) {
            return obj.richText.map((rt) => rt.text || "").join("").trim();
        }
        if (obj.text !== undefined) return String(obj.text).trim();
        if (obj.result !== undefined) return String(obj.result).trim();
    }
    return String(val).trim();
};

const toNumber = (val: unknown): number => {
    if (val === null || val === undefined || val === "") return 0;
    if (typeof val === "number") return val;
    if (val instanceof Date) return 0;
    if (typeof val === "object" && val !== null) {
        const obj = val as { result?: unknown; text?: unknown };
        if (obj.result !== undefined) return toNumber(obj.result);
        if (obj.text !== undefined) return toNumber(obj.text);
    }
    const cleaned = String(val).replace(/,/g, "").trim();
    const num = Number(cleaned);
    return isNaN(num) ? 0 : num;
};

const normalize = (s: string): string => s.toLowerCase().replace(/\s+/g, "");

const findPartialCol = (headers: unknown[], keyword: string): number => {
    const normalizedKeyword = normalize(keyword);
    return headers.findIndex((h: unknown) => normalize(asString(h)).includes(normalizedKeyword));
};

// exact header match (needed for short headers like "From" / "To" / "PI")
const findExactCol = (headers: unknown[], ...labels: string[]): number => {
    const wanted = labels.map(normalize);
    return headers.findIndex((h: unknown) => wanted.includes(normalize(asString(h))));
};

// NEW: try several keywords in order, return the first column that matches
const findFirstPartialCol = (headers: unknown[], ...keywords: string[]): number => {
    for (const keyword of keywords) {
        const idx = findPartialCol(headers, keyword);
        if (idx !== -1) return idx;
    }
    return -1;
};

const buildMergedHeaders = (rawData: unknown[][], headerRowIndex: number): unknown[] => {
    const fieldHeaders: unknown[] = rawData[headerRowIndex] ?? [];
    const sectionHeaders: unknown[] = headerRowIndex > 0 ? rawData[headerRowIndex - 1] ?? [] : [];
    return fieldHeaders.map((cell, idx) => (asString(cell) ? cell : sectionHeaders[idx]));
};

type WorksheetRow = { values: unknown[]; number?: number };
type WorksheetReader = AsyncIterable<WorksheetRow> & { name?: string; state?: string };

const toDenseRow = (row: WorksheetRow): unknown[] => {
    const denseRow: unknown[] = [];
    if (Array.isArray(row.values)) {
        for (let i = 1; i < row.values.length; i++) denseRow.push(row.values[i]);
    }
    return denseRow;
};

async function readAllRowsAndFindHeader(
    worksheetReader: WorksheetReader,
    keywords: string[],
    minScore: number,
    scanLimit: number
): Promise<{ allRows: unknown[][]; headerRowIndex: number }> {
    const allRows: unknown[][] = [];
    const normalizedKeywords = keywords.map(normalize);

    const scoreRow = (row: unknown[]): number => {
        if (!Array.isArray(row)) return 0;
        return normalizedKeywords.filter((kw) =>
            row.some((cell) => normalize(asString(cell)).includes(kw))
        ).length;
    };

    for await (const row of worksheetReader) allRows.push(toDenseRow(row));

    let headerRowIndex = -1;
    let bestScore = 0;
    const searchLimit = Math.min(scanLimit, allRows.length);
    for (let i = 0; i < searchLimit; i++) {
        const score = scoreRow(allRows[i] ?? []);
        if (score > bestScore) {
            bestScore = score;
            headerRowIndex = i;
        }
    }
    if (bestScore < minScore) headerRowIndex = -1;

    return { allRows, headerRowIndex };
}

// ── Sheet Processing Functions ────────────────────────────────────
const buildAOPDeliveryColIndex = (headers: unknown[]): AOPDeliveryColumnIndices => ({
    challanDate: findPartialCol(headers, "date of challan"), challanNo: findPartialCol(headers, "challan no"),
    month: findPartialCol(headers, "month"), salesContractNo: findPartialCol(headers, "sales contract"),
    buyer: findPartialCol(headers, "buyer"), jobNo: findPartialCol(headers, "job no"),
    poNo: findPartialCol(headers, "po no"), style: findPartialCol(headers, "style"),
    color: findPartialCol(headers, "color"), composition: findPartialCol(headers, "composition"),
    deliveryForAop: findPartialCol(headers, "delivery for aop"), afterAopFabricRcvd: findPartialCol(headers, "after aop fabric rcvd"),
    aopFinishFabricRcvd: findPartialCol(headers, "aop finish fabric rcvd"), aopReceivedFromFactoryName: findPartialCol(headers, "aop received from factory"),
    aopFabricDeliveryFactoryNameSM: findPartialCol(headers, "aop fabric delivery factory"), aopFinishFabricRcvp: findPartialCol(headers, "aop finish fabric rcvd"),
    fabricReturnFromAop: findPartialCol(headers, "fabric return from aop")
});

const parseAOPDeliveryRow = (row: unknown[], colIndex: AOPDeliveryColumnIndices): AOPDeliveryParsedRow => ({
    challanDate: parseDateValue(getCellValue(row, colIndex.challanDate)), challanNo: toNumber(getCellValue(row, colIndex.challanNo)),
    month: asString(getCellValue(row, colIndex.month)), salesContractNo: asString(getCellValue(row, colIndex.salesContractNo)),
    buyer: asString(getCellValue(row, colIndex.buyer)), jobNo: asString(getCellValue(row, colIndex.jobNo)),
    poNo: asString(getCellValue(row, colIndex.poNo)), style: asString(getCellValue(row, colIndex.style)),
    color: asString(getCellValue(row, colIndex.color)), composition: asString(getCellValue(row, colIndex.composition)),
    deliveryForAop: toNumber(getCellValue(row, colIndex.deliveryForAop)), afterAopFabricRcvd: toNumber(getCellValue(row, colIndex.afterAopFabricRcvd)),
    aopReceivedFromFactoryName: asString(getCellValue(row, colIndex.aopReceivedFromFactoryName)), aopFinishFabricRcvd: toNumber(getCellValue(row, colIndex.aopFinishFabricRcvd)),
    aopFabricDeliveryFactoryNameSM: asString(getCellValue(row, colIndex.aopFabricDeliveryFactoryNameSM)), fabricReturnFromAop: toNumber(getCellValue(row, colIndex.fabricReturnFromAop))
});

const isValidAOPDeliveryRow = (row: AOPDeliveryParsedRow): boolean => !!(row.jobNo && (row.deliveryForAop > 0 || row.afterAopFabricRcvd > 0 || row.aopFinishFabricRcvd > 0 || row.fabricReturnFromAop > 0));

async function processAOPDeliverySheet(worksheetReader: WorksheetReader): Promise<{ parsedRows: AOPDeliveryParsedRow[]; headerFound: boolean }> {
    const AOP_DEL_KEYWORDS = ["challan no", "job no", "delivery for aop", "after aop fabric rcvd", "aop finish fabric rcvd", "fabric return from aop"];
    const { allRows, headerRowIndex } = await readAllRowsAndFindHeader(worksheetReader, AOP_DEL_KEYWORDS, 2, 15);
    if (headerRowIndex === -1) return { parsedRows: [] as AOPDeliveryParsedRow[], headerFound: false };
    const headers = buildMergedHeaders(allRows, headerRowIndex);
    const colIndex = buildAOPDeliveryColIndex(headers);
    const parsedRows: AOPDeliveryParsedRow[] = [];
    for (let i = headerRowIndex + 1; i < allRows.length; i++) {
        const parsed = parseAOPDeliveryRow(allRows[i] ?? [], colIndex);
        if (isValidAOPDeliveryRow(parsed)) parsedRows.push(parsed);
    }
    return { parsedRows, headerFound: true };
}

interface YarnGreyRcvdColumnIndices { challanDate: number; challanNo: number; jobNo: number; color: number; composition: number; yarnDeliveryForKnitting: number; greyReceivedQty: number; yarnReturn: number; nameOfKnittingFactory: number; }
const buildYarnGreyRcvdColIndex = (headers: unknown[]): YarnGreyRcvdColumnIndices => ({ challanDate: findPartialCol(headers, "date of challan"), challanNo: findPartialCol(headers, "challan no"), jobNo: findPartialCol(headers, "job no"), color: findPartialCol(headers, "color"), composition: findPartialCol(headers, "composition"), yarnDeliveryForKnitting: findPartialCol(headers, "yarn delivery for knitting"), greyReceivedQty: findPartialCol(headers, "grey received"), yarnReturn: findPartialCol(headers, "yarn return"), nameOfKnittingFactory: findPartialCol(headers, "name of knitting factory") });
const parseYarnGreyRcvdRow = (row: unknown[], colIndex: YarnGreyRcvdColumnIndices): YarnGreyRcvdParsedRow => ({ challanDate: parseDateValue(getCellValue(row, colIndex.challanDate)), challanNo: toNumber(getCellValue(row, colIndex.challanNo)), jobNo: asString(getCellValue(row, colIndex.jobNo)), color: asString(getCellValue(row, colIndex.color)), composition: asString(getCellValue(row, colIndex.composition)), yarnDeliveryForKnitting: toNumber(getCellValue(row, colIndex.yarnDeliveryForKnitting)), greyReceivedQty: toNumber(getCellValue(row, colIndex.greyReceivedQty)), yarnReturn: toNumber(getCellValue(row, colIndex.yarnReturn)), nameOfKnittingFactory: asString(getCellValue(row, colIndex.nameOfKnittingFactory)) });
const isValidYarnGreyRcvdRow = (row: YarnGreyRcvdParsedRow): boolean => !!(row.jobNo && (row.yarnDeliveryForKnitting > 0 || row.greyReceivedQty > 0 || row.yarnReturn > 0));
async function processYarnGreyRcvdSheet(worksheetReader: WorksheetReader): Promise<{ parsedRows: YarnGreyRcvdParsedRow[]; headerFound: boolean }> {
    const YARN_GREY_RCVD_KEYWORDS = ["challan no", "job no", "yarn delivery for knitting", "grey received"];
    const { allRows, headerRowIndex } = await readAllRowsAndFindHeader(worksheetReader, YARN_GREY_RCVD_KEYWORDS, 2, 15);
    if (headerRowIndex === -1) return { parsedRows: [] as YarnGreyRcvdParsedRow[], headerFound: false };
    const headers = buildMergedHeaders(allRows, headerRowIndex);
    const colIndex = buildYarnGreyRcvdColIndex(headers);
    const parsedRows: YarnGreyRcvdParsedRow[] = [];
    for (let i = headerRowIndex + 1; i < allRows.length; i++) {
        const parsed = parseYarnGreyRcvdRow(allRows[i] ?? [], colIndex);
        if (isValidYarnGreyRcvdRow(parsed)) parsedRows.push(parsed);
    }
    return { parsedRows, headerFound: true };
}

interface DyeingGreyDeliveryColumnIndices { challanDate: number; challanNo: number; jobNo: number; color: number; composition: number; greyDeliveryQty: number; greyReceivedQty: number; finishReceivedQty: number; dyeingFactoryName: number; toFactory: number; fromFactory: number; greyReturnFromFactory: number; }
const buildDyeingGreyDeliveryColIndex = (headers: unknown[]): DyeingGreyDeliveryColumnIndices => ({ challanDate: findPartialCol(headers, "date of challan"), challanNo: findPartialCol(headers, "challan no"), jobNo: findPartialCol(headers, "job no"), color: findPartialCol(headers, "color"), composition: findPartialCol(headers, "composition"), greyDeliveryQty: findPartialCol(headers, "grey fabric del"), greyReceivedQty: findPartialCol(headers, "grey fabric rcvd"), finishReceivedQty: findPartialCol(headers, "finish fabric rcvd"), dyeingFactoryName: findPartialCol(headers, "dyeing factory name"), toFactory: findPartialCol(headers, "finished fabric delivery"), greyReturnFromFactory: findPartialCol(headers, "grey return from dyeing"), fromFactory: findPartialCol(headers, "remarks") });
const parseDyeingGreyDeliveryRow = (row: unknown[], colIndex: DyeingGreyDeliveryColumnIndices): DyeingGreyDeliveryParsedRow => ({ challanDate: parseDateValue(getCellValue(row, colIndex.challanDate)), challanNo: toNumber(getCellValue(row, colIndex.challanNo)), jobNo: asString(getCellValue(row, colIndex.jobNo)), color: asString(getCellValue(row, colIndex.color)), composition: asString(getCellValue(row, colIndex.composition)), greyDeliveryQty: toNumber(getCellValue(row, colIndex.greyDeliveryQty)), greyReceivedQty: toNumber(getCellValue(row, colIndex.greyReceivedQty)), finishReceivedQty: toNumber(getCellValue(row, colIndex.finishReceivedQty)), dyeingFactoryName: asString(getCellValue(row, colIndex.dyeingFactoryName)), toFactory: asString(getCellValue(row, colIndex.toFactory)), fromFactory: asString(getCellValue(row, colIndex.fromFactory)), greyReturnFromFactory: toNumber(getCellValue(row, colIndex.greyReturnFromFactory)) });
const isValidDyeingGreyDeliveryRow = (row: DyeingGreyDeliveryParsedRow): boolean => !!(row.jobNo && (row.greyDeliveryQty > 0 || row.greyReceivedQty > 0 || row.finishReceivedQty > 0 || row.greyReturnFromFactory > 0));
async function processDyeingGreyDeliverySheet(worksheetReader: WorksheetReader): Promise<{ parsedRows: DyeingGreyDeliveryParsedRow[]; headerFound: boolean }> {
    const DYEING_GREY_DELIVERY_KEYWORDS = ["challan no", "job no", "dyeing delivery", "dyeing received", "grey return from dyeing"];
    const { allRows, headerRowIndex } = await readAllRowsAndFindHeader(worksheetReader, DYEING_GREY_DELIVERY_KEYWORDS, 2, 15);
    if (headerRowIndex === -1) return { parsedRows: [] as DyeingGreyDeliveryParsedRow[], headerFound: false };
    const headers = buildMergedHeaders(allRows, headerRowIndex);
    const colIndex = buildDyeingGreyDeliveryColIndex(headers);
    const parsedRows: DyeingGreyDeliveryParsedRow[] = [];
    for (let i = headerRowIndex + 1; i < allRows.length; i++) {
        const parsed = parseDyeingGreyDeliveryRow(allRows[i] ?? [], colIndex);
        if (isValidDyeingGreyDeliveryRow(parsed)) parsedRows.push(parsed);
    }
    return { parsedRows, headerFound: true };
}

const buildStyleReqColIndex = (headers: unknown[]): StyleReqColumnIndices => ({ salesContractNo: findPartialCol(headers, "sales contract"), buyer: findPartialCol(headers, "buyer"), jobNo: findPartialCol(headers, "job no"), poNo: findPartialCol(headers, "po no"), style: findPartialCol(headers, "style"), color: findPartialCol(headers, "color"), composition: findPartialCol(headers, "composition"), finishDia: findPartialCol(headers, "finish dia"), orderQty: findPartialCol(headers, "order qty"), finishFabricRequired: findPartialCol(headers, "finish fabric"), processLoss: findPartialCol(headers, "process loss"), additional: findPartialCol(headers, "additional") });
const parseStyleReqRow = (row: unknown[], colIndex: StyleReqColumnIndices): ParsedRow => ({ salesContractNo: asString(getCellValue(row, colIndex.salesContractNo)), buyer: asString(getCellValue(row, colIndex.buyer)), jobNo: asString(getCellValue(row, colIndex.jobNo)), poNo: asString(getCellValue(row, colIndex.poNo)), style: asString(getCellValue(row, colIndex.style)), color: asString(getCellValue(row, colIndex.color)), composition: asString(getCellValue(row, colIndex.composition)), finishDia: asString(getCellValue(row, colIndex.finishDia)), orderQty: toNumber(getCellValue(row, colIndex.orderQty)), finishFabricRequired: toNumber(getCellValue(row, colIndex.finishFabricRequired)), processLoss: Math.round(toNumber(getCellValue(row, colIndex.processLoss)) * 100 * 100) / 100, additional: toNumber(getCellValue(row, colIndex.additional)) });
const isValidStyleReqRow = (row: ParsedRow): boolean => !!(row.salesContractNo || row.jobNo || row.style || row.poNo);
async function processStyleReqSheet(worksheetReader: WorksheetReader): Promise<{ parsedRows: ParsedRow[]; headerFound: boolean }> {
    const STYLE_REQ_KEYWORDS = ["sales contract", "buyer", "job no", "po no", "style", "color", "composition"];
    const { allRows, headerRowIndex } = await readAllRowsAndFindHeader(worksheetReader, STYLE_REQ_KEYWORDS, 4, 15);
    if (headerRowIndex === -1) return { parsedRows: [] as ParsedRow[], headerFound: false };
    const headers = buildMergedHeaders(allRows, headerRowIndex);
    const colIndex = buildStyleReqColIndex(headers);
    const parsedRows: ParsedRow[] = [];
    for (let i = headerRowIndex + 1; i < allRows.length; i++) {
        const parsed = parseStyleReqRow(allRows[i] ?? [], colIndex);
        if (isValidStyleReqRow(parsed)) parsedRows.push(parsed);
    }
    return { parsedRows, headerFound: true };
}

const buildKWOColIndex = (headers: unknown[]): KWOColumnIndices => ({ workOrderDate: findPartialCol(headers, "work order date"), workOrderNo: findPartialCol(headers, "work order no"), month: findPartialCol(headers, "month"), salesContractNo: findPartialCol(headers, "sales contract"), buyer: findPartialCol(headers, "buyer"), jobNo: findPartialCol(headers, "job no"), poNo: findPartialCol(headers, "po no"), style: findPartialCol(headers, "style"), color: findPartialCol(headers, "color"), composition: findPartialCol(headers, "composition"), knittingFactoryName: findPartialCol(headers, "knitting factory name"), knittingWorkOrderQty: findPartialCol(headers, "knitting work order"), knittingPricePerKg: findPartialCol(headers, "knitting price per kg") });
const buildAWOColIndex = (headers: unknown[]): AWOColumnIndices => ({ workOrderDate: findPartialCol(headers, "work order place date"), workOrderNo: findPartialCol(headers, "work order no"), month: findPartialCol(headers, "month"), salesContractNo: findPartialCol(headers, "sales contract"), buyer: findPartialCol(headers, "buyer"), jobNo: findPartialCol(headers, "job no"), poNo: findPartialCol(headers, "po no"), style: findPartialCol(headers, "style"), color: findPartialCol(headers, "color"), composition: findPartialCol(headers, "composition"), awoFactoryName: findPartialCol(headers, "aop factory name"), awoWorkOrderQty: findPartialCol(headers, "aop work order"), awoPricePerKg: findPartialCol(headers, "aop price per kg"), fabricReturnFromAop: findPartialCol(headers, "fabric return from aop") });
const buildDWOColIndex = (headers: unknown[]): DWOColumnIndices => ({ workOrderDate: findPartialCol(headers, "work order place date"), workOrderNo: findPartialCol(headers, "work order no"), month: findPartialCol(headers, "month"), salesContractNo: findPartialCol(headers, "sales contract"), buyer: findPartialCol(headers, "buyer"), jobNo: findPartialCol(headers, "job no"), poNo: findPartialCol(headers, "po no"), style: findPartialCol(headers, "style"), color: findPartialCol(headers, "color"), composition: findPartialCol(headers, "composition"), dwoFactoryName: findPartialCol(headers, "dyeing factory name"), dwoWorkOrderQty: findPartialCol(headers, "dyeing work order"), dwoPricePerKg: findPartialCol(headers, "dyeing price per kg") });
const parseKWORow = (row: unknown[], colIndex: KWOColumnIndices): KWOParsedRow => ({ workOrderDate: asString(getCellValue(row, colIndex.workOrderDate)), workOrderNo: asString(getCellValue(row, colIndex.workOrderNo)), month: asString(getCellValue(row, colIndex.month)), salesContractNo: asString(getCellValue(row, colIndex.salesContractNo)), buyer: asString(getCellValue(row, colIndex.buyer)), jobNo: asString(getCellValue(row, colIndex.jobNo)), poNo: asString(getCellValue(row, colIndex.poNo)), style: asString(getCellValue(row, colIndex.style)), color: asString(getCellValue(row, colIndex.color)), composition: asString(getCellValue(row, colIndex.composition)), knittingFactoryName: asString(getCellValue(row, colIndex.knittingFactoryName)), knittingWorkOrderQty: toNumber(getCellValue(row, colIndex.knittingWorkOrderQty)), knittingPricePerKg: toNumber(getCellValue(row, colIndex.knittingPricePerKg)) });
const parseAWORow = (row: unknown[], colIndex: AWOColumnIndices): AWOParsedRow => ({ workOrderDate: asString(getCellValue(row, colIndex.workOrderDate)), workOrderNo: asString(getCellValue(row, colIndex.workOrderNo)), month: asString(getCellValue(row, colIndex.month)), salesContractNo: asString(getCellValue(row, colIndex.salesContractNo)), buyer: asString(getCellValue(row, colIndex.buyer)), jobNo: asString(getCellValue(row, colIndex.jobNo)), poNo: asString(getCellValue(row, colIndex.poNo)), style: asString(getCellValue(row, colIndex.style)), color: asString(getCellValue(row, colIndex.color)), composition: asString(getCellValue(row, colIndex.composition)), awoFactoryName: asString(getCellValue(row, colIndex.awoFactoryName)), awoWorkOrderQty: toNumber(getCellValue(row, colIndex.awoWorkOrderQty)), awoPricePerKg: toNumber(getCellValue(row, colIndex.awoPricePerKg)), fabricReturnFromAop: toNumber(getCellValue(row, colIndex.fabricReturnFromAop)) });
const parseDWORow = (row: unknown[], colIndex: DWOColumnIndices): DWOParsedRow => ({ workOrderDate: asString(getCellValue(row, colIndex.workOrderDate)), workOrderNo: asString(getCellValue(row, colIndex.workOrderNo)), month: asString(getCellValue(row, colIndex.month)), salesContractNo: asString(getCellValue(row, colIndex.salesContractNo)), buyer: asString(getCellValue(row, colIndex.buyer)), jobNo: asString(getCellValue(row, colIndex.jobNo)), poNo: asString(getCellValue(row, colIndex.poNo)), style: asString(getCellValue(row, colIndex.style)), color: asString(getCellValue(row, colIndex.color)), composition: asString(getCellValue(row, colIndex.composition)), dwoFactoryName: asString(getCellValue(row, colIndex.dwoFactoryName)), dwoWorkOrderQty: toNumber(getCellValue(row, colIndex.dwoWorkOrderQty)), dwoPricePerKg: toNumber(getCellValue(row, colIndex.dwoPricePerKg)) });
const isValidKWORow = (row: KWOParsedRow): boolean => !!(row.workOrderNo || row.jobNo || row.style);
const isValidAWORow = (row: AWOParsedRow): boolean => !!(row.workOrderNo || row.jobNo || row.style);
const isValidDWORow = (row: DWOParsedRow): boolean => !!(row.workOrderNo || row.jobNo || row.style);

async function processKWOSheet(worksheetReader: WorksheetReader): Promise<{ parsedRows: KWOParsedRow[]; headerFound: boolean }> {
    const { allRows, headerRowIndex } = await readAllRowsAndFindHeader(worksheetReader, ["work order no", "month", "job no", "style", "color", "composition", "knitting factory name"], 4, 15);
    if (headerRowIndex === -1) return { parsedRows: [] as KWOParsedRow[], headerFound: false };
    const headers = buildMergedHeaders(allRows, headerRowIndex);
    const colIndex = buildKWOColIndex(headers);
    const parsedRows: KWOParsedRow[] = [];
    for (let i = headerRowIndex + 1; i < allRows.length; i++) {
        const parsed = parseKWORow(allRows[i] ?? [], colIndex);
        if (isValidKWORow(parsed)) parsedRows.push(parsed);
    }
    return { parsedRows, headerFound: true };
}
async function processAWOSheet(worksheetReader: WorksheetReader): Promise<{ parsedRows: AWOParsedRow[]; headerFound: boolean }> {
    const { allRows, headerRowIndex } = await readAllRowsAndFindHeader(worksheetReader, ["work order no", "month", "job no", "style", "color", "composition", "aop factory name"], 4, 15);
    if (headerRowIndex === -1) return { parsedRows: [] as AWOParsedRow[], headerFound: false };
    const headers = buildMergedHeaders(allRows, headerRowIndex);
    const colIndex = buildAWOColIndex(headers);
    const parsedRows: AWOParsedRow[] = [];
    for (let i = headerRowIndex + 1; i < allRows.length; i++) {
        const parsed = parseAWORow(allRows[i] ?? [], colIndex);
        if (isValidAWORow(parsed)) parsedRows.push(parsed);
    }
    return { parsedRows, headerFound: true };
}
async function processDWOSheet(worksheetReader: WorksheetReader): Promise<{ parsedRows: DWOParsedRow[]; headerFound: boolean }> {
    const { allRows, headerRowIndex } = await readAllRowsAndFindHeader(worksheetReader, ["work order no", "month", "job no", "style", "color", "composition", "dyeing factory name"], 4, 15);
    if (headerRowIndex === -1) return { parsedRows: [] as DWOParsedRow[], headerFound: false };
    const headers = buildMergedHeaders(allRows, headerRowIndex);
    const colIndex = buildDWOColIndex(headers);
    const parsedRows: DWOParsedRow[] = [];
    for (let i = headerRowIndex + 1; i < allRows.length; i++) {
        const parsed = parseDWORow(allRows[i] ?? [], colIndex);
        if (isValidDWORow(parsed)) parsedRows.push(parsed);
    }
    return { parsedRows, headerFound: true };
}

// ══════════════════════════════════════════════════════════════════
// YARN STOCK  (matches the real sheet headers)
// ══════════════════════════════════════════════════════════════════
//   LC NUMBER | PI NUMBER | BRAND | COUNT | COMPOSITION | LOT | PHYSICAL YARN QTY
//
//   BRAND              -> supplierName
//   PHYSICAL YARN QTY  -> physicalBalanceQty
//   PI NUMBER          -> piNo
//   LC NUMBER          -> lcNo
//
// Older header names ("SUPPLIERS", "PHYSICAL BALANCE QTY", "PI NO", "LC NO")
// are still accepted.
const buildYarnStockColIndex = (headers: unknown[]): YarnStockColumnIndices => {
    // PI / LC: exact labels first, then partial match.
    let piNo = findExactCol(headers, "pi number", "pi no", "pi no.", "pi#", "pi");
    if (piNo === -1) piNo = findFirstPartialCol(headers, "pi number", "pi no");

    let lcNo = findExactCol(headers, "lc number", "lc no", "lc no.", "lc#", "lc");
    if (lcNo === -1) lcNo = findFirstPartialCol(headers, "lc number", "lc no");

    return {
        supplierName: findFirstPartialCol(headers, "brand", "supplier"),
        count: findPartialCol(headers, "count"),
        composition: findPartialCol(headers, "composition"),
        lotNo: findPartialCol(headers, "lot"),
        physicalBalanceQty: findFirstPartialCol(headers, "physical yarn qty", "physical balance qty", "physical qty"),
        piNo,
        lcNo,
    };
};
type YarnStockParsedRowWithReferences = YarnStockParsedRow & { piNo: string; lcNo: string };
const parseYarnStockRow = (row: unknown[], colIndex: YarnStockColumnIndices): YarnStockParsedRowWithReferences => ({
    supplierName: asString(getCellValue(row, colIndex.supplierName)),
    count: asString(getCellValue(row, colIndex.count)),
    composition: asString(getCellValue(row, colIndex.composition)),
    lotNo: asString(getCellValue(row, colIndex.lotNo)),
    physicalBalanceQty: asString(getCellValue(row, colIndex.physicalBalanceQty)),
    piNo: asString(getCellValue(row, colIndex.piNo)),
    lcNo: asString(getCellValue(row, colIndex.lcNo)),
});
const isValidYarnStockRow = (row: YarnStockParsedRow): boolean => !!(row.supplierName && row.count);
async function processYarnStockSheet(worksheetReader: WorksheetReader): Promise<{ parsedRows: YarnStockParsedRow[]; headerFound: boolean }> {
    const YARN_STOCK_KEYWORDS = ["brand", "supplier", "count", "composition", "lot", "physical yarn qty", "physical balance qty", "pi number", "pi no", "lc number", "lc no"];
    const { allRows, headerRowIndex } = await readAllRowsAndFindHeader(worksheetReader, YARN_STOCK_KEYWORDS, 3, 15);
    if (headerRowIndex === -1) return { parsedRows: [] as YarnStockParsedRow[], headerFound: false };
    const headers = buildMergedHeaders(allRows, headerRowIndex);
    const colIndex = buildYarnStockColIndex(headers);
    console.log(
        `📋 YARN STOCK columns -> supplier: ${colIndex.supplierName}, count: ${colIndex.count}, composition: ${colIndex.composition}, ` +
        `lot: ${colIndex.lotNo}, qty: ${colIndex.physicalBalanceQty}, PI: ${colIndex.piNo}, LC: ${colIndex.lcNo} (-1 = not found)`
    );
    const parsedRows: YarnStockParsedRow[] = [];
    for (let i = headerRowIndex + 1; i < allRows.length; i++) {
        const parsed = parseYarnStockRow(allRows[i] ?? [], colIndex);
        if (isValidYarnStockRow(parsed)) parsedRows.push(parsed);
    }
    return { parsedRows, headerFound: true };
}

const buildYdStockColIndex = (headers: unknown[]): YdStockColumnIndices => ({ count: findPartialCol(headers, "count"), composition: findPartialCol(headers, "composition"), buyer: findPartialCol(headers, "buyer"), jobNo: findPartialCol(headers, "job number"), styleNo: findPartialCol(headers, "style name"), color: findPartialCol(headers, "colour"), dyedYarnLot: findPartialCol(headers, "dyed yarn lot"), yarnDyedStock: findPartialCol(headers, "yarn dyed stock") });
const parseYdStockRow = (row: unknown[], colIndex: YdStockColumnIndices): YdStockParsedRow => ({ count: asString(getCellValue(row, colIndex.count)), composition: asString(getCellValue(row, colIndex.composition)), buyer: asString(getCellValue(row, colIndex.buyer)), jobNo: asString(getCellValue(row, colIndex.jobNo)), styleNo: asString(getCellValue(row, colIndex.styleNo)), color: asString(getCellValue(row, colIndex.color)), dyedYarnLot: asString(getCellValue(row, colIndex.dyedYarnLot)), yarnDyedStock: asString(getCellValue(row, colIndex.yarnDyedStock)) });
const isValidYdStockRow = (row: YdStockParsedRow): boolean => !!(row.count && row.buyer);
async function processYdStockSheet(worksheetReader: WorksheetReader): Promise<{ parsedRows: YdStockParsedRow[]; headerFound: boolean }> {
    const { allRows, headerRowIndex } = await readAllRowsAndFindHeader(worksheetReader, ["count", "composition", "buyer", "job number", "style name", "colour", "dyed yarn lot", "yarn dyed stock"], 4, 15);
    if (headerRowIndex === -1) return { parsedRows: [] as YdStockParsedRow[], headerFound: false };
    const headers = buildMergedHeaders(allRows, headerRowIndex);
    const colIndex = buildYdStockColIndex(headers);
    const parsedRows: YdStockParsedRow[] = [];
    for (let i = headerRowIndex + 1; i < allRows.length; i++) {
        const parsed = parseYdStockRow(allRows[i] ?? [], colIndex);
        if (isValidYdStockRow(parsed)) parsedRows.push(parsed);
    }
    return { parsedRows, headerFound: true };
}

// ══════════════════════════════════════════════════════════════════
// FIX ASSET SUMMARY PROCESSING
// ══════════════════════════════════════════════════════════════════
//
// This importer intentionally reads the SUMMARY worksheet only.
// The sample workbook has "SUMMARY " (trailing whitespace), so sheet
// names are trimmed and normalized before matching.
//
// SUMMARY layout:
//   Header row: 8
//   Data starts: row 9
//
// The FIX ASSET MOVEMENT worksheet is deliberately not used here.
// It has a different structure and must not be selected as SUMMARY.

const FIX_ASSET_SUMMARY_HEADER_ROW_INDEX = 7; // Excel row 8 (zero-based)
const FIX_ASSET_SUMMARY_NAME = "summary";

const normalizeSheetName = (value: string): string =>
    value.trim().toLowerCase().replace(/[^a-z0-9]/g, "");

const buildFixAssetSummaryColIndex = (
    headers: unknown[]
): FixAssetSummaryColumnIndices => ({
    source: findExactCol(headers, "source"),
    assetType: findPartialCol(headers, "assets type"),
    category: findPartialCol(headers, "assets category"),
    description: findPartialCol(headers, "item description"),
    assetCode: findPartialCol(headers, "asset code"),
    openingQty: findPartialCol(headers, "opening qty"),
    additionsQty: findPartialCol(headers, "additions qty"),
    disposedQty: findPartialCol(headers, "disposed qty"),
    sentQty: findPartialCol(headers, "send to another"),
    receivedQty: findPartialCol(headers, "received from another"),
    carryingQty: findPartialCol(headers, "carring qty"),
    amount: findPartialCol(headers, "total value"),
    remarks: findPartialCol(headers, "remarks"),
});

const isValidFixAssetSummaryHeader = (
    col: FixAssetSummaryColumnIndices,
    headers: unknown[]
): boolean => {
    // Movement sheets contain a Challan column; SUMMARY does not.
    const hasChallanColumn = findPartialCol(headers, "challan") !== -1;

    return (
        !hasChallanColumn &&
        col.source !== -1 &&
        col.assetType !== -1 &&
        col.category !== -1 &&
        col.description !== -1 &&
        col.assetCode !== -1 &&
        col.openingQty !== -1 &&
        col.additionsQty !== -1 &&
        col.disposedQty !== -1 &&
        col.sentQty !== -1 &&
        col.receivedQty !== -1 &&
        col.carryingQty !== -1 &&
        col.amount !== -1
    );
};

const parseFixAssetSummaryRow = (
    row: unknown[],
    col: FixAssetSummaryColumnIndices
): FixAssetSummaryParsedRow => ({
    source: asString(getCellValue(row, col.source)),
    assetType: asString(getCellValue(row, col.assetType)),
    category: asString(getCellValue(row, col.category)),
    description: asString(getCellValue(row, col.description)),
    assetCode: asString(getCellValue(row, col.assetCode)),
    openingQty: toNumber(getCellValue(row, col.openingQty)),
    additionsQty: toNumber(getCellValue(row, col.additionsQty)),
    disposedQty: toNumber(getCellValue(row, col.disposedQty)),
    sentQty: toNumber(getCellValue(row, col.sentQty)),
    receivedQty: toNumber(getCellValue(row, col.receivedQty)),
    amount: toNumber(getCellValue(row, col.amount)),
    remarks: col.remarks !== -1
        ? asString(getCellValue(row, col.remarks))
        : "",
});

const isValidFixAssetSummaryRow = (
    row: FixAssetSummaryParsedRow
): boolean => {
    // Ignore blank rows and worksheet totals.
    // Real asset rows should have an identifying text field.
    return Boolean(
        row.description ||
        row.assetCode ||
        row.category ||
        row.assetType
    );
};

async function processFixAssetSummarySheet(
    worksheetReader: WorksheetReader
): Promise<{
    parsedRows: FixAssetSummaryParsedRow[];
    headerFound: boolean;
    sheetName: string;
}> {
    const sheetName = worksheetReader.name || "";
    const parsedRows: FixAssetSummaryParsedRow[] = [];

    let fallbackRowNumber = 1;
    let colIndex: FixAssetSummaryColumnIndices | null = null;
    let headerFound = false;

    for await (const worksheetRow of worksheetReader) {
        const row = toDenseRow(worksheetRow);
        const excelRowNumber = worksheetRow.number ?? fallbackRowNumber;

        if (excelRowNumber === FIX_ASSET_SUMMARY_HEADER_ROW_INDEX + 1) {
            colIndex = buildFixAssetSummaryColIndex(row);
            headerFound = isValidFixAssetSummaryHeader(colIndex, row);

            if (!headerFound) {
                // This is not the SUMMARY worksheet. Do not retain its rows.
                colIndex = null;
            }
        } else if (
            excelRowNumber > FIX_ASSET_SUMMARY_HEADER_ROW_INDEX + 1 &&
            headerFound &&
            colIndex
        ) {
            const parsed = parseFixAssetSummaryRow(row, colIndex);

            if (isValidFixAssetSummaryRow(parsed)) {
                parsedRows.push(parsed);
            }
        }

        fallbackRowNumber = excelRowNumber + 1;
    }

    return {
        parsedRows,
        headerFound,
        sheetName,
    };
}

// ── Main Controller ──────────────────────────────────────────────
export const fileUpload = async (req: MulterRequest, res: Response): Promise<void> => {
    console.log("📥 File upload hit");
    const startTime = Date.now();

    try {
        if (!req.file) {
            res.status(400).json({ error: "No file uploaded" });
            return;
        }

        const workbookReader = new ExcelJS.stream.xlsx.WorkbookReader(req.file.path, { sharedStrings: "cache" });

        let parsedRows: ParsedRow[] = [];
        let styleReqHeaderFound = false;
        let styleReqSheetName = "";

        let parsedRowsKWO: KWOParsedRow[] = [];
        let kwoHeaderFound = false;
        let kwoSheetName = "";

        let parsedRowsAWO: AWOParsedRow[] = [];
        let awoHeaderFound = false;
        let awoSheetName = "";

        let parsedRowsDWO: DWOParsedRow[] = [];
        let dwoHeaderFound = false;
        let dwoSheetName = "";

        let parsedRowsAOPDel: AOPDeliveryParsedRow[] = [];
        let aopDelHeaderFound = false;
        let aopDelSheetName = "";

        let parsedRowsYarnGreyRcvd: YarnGreyRcvdParsedRow[] = [];
        let yarnGreyRcvdHeaderFound = false;
        let yarnGreyRcvdSheetName = "";

        let parsedRowsDyeingGreyDelivery: DyeingGreyDeliveryParsedRow[] = [];
        let dyeingGreyDeliveryHeaderFound = false;
        let dyeingGreyDeliverySheetName = "";

        let parsedRowsYarnStock: YarnStockParsedRow[] = [];
        let yarnStockHeaderFound = false;
        let yarnStockSheetName = "";

        let parsedRowsYdStock: YdStockParsedRow[] = [];
        let ydStockHeaderFound = false;
        let ydStockSheetName = "";

        // Fix Asset SUMMARY variables
        let parsedRowsFixAssetSummary: FixAssetSummaryParsedRow[] = [];
        let fixAssetSummaryHeaderFound = false;
        let fixAssetSummarySheetName = "";
        let fixAssetSummaryPriority = 0;

        const sheetsSeen: string[] = [];

        for await (const worksheetReader of workbookReader) {
            const ws = worksheetReader as WorksheetReader;
            const sheetName = ws.name || "";
            const sheetState = ws.state || "visible";
            sheetsSeen.push(`${sheetName} [${sheetState}]`);

            if (sheetName === "STYLE REQUIRMENT") {
                const result = await processStyleReqSheet(ws);
                parsedRows = result.parsedRows;
                styleReqHeaderFound = result.headerFound;
                styleReqSheetName = sheetName;
            } else if (sheetName === "K.W.O") {
                const result = await processKWOSheet(ws);
                parsedRowsKWO = result.parsedRows;
                kwoHeaderFound = result.headerFound;
                kwoSheetName = sheetName;
            } else if (sheetName === "A.W.O") {
                const result = await processAWOSheet(ws);
                parsedRowsAWO = result.parsedRows;
                awoHeaderFound = result.headerFound;
                awoSheetName = sheetName;
            } else if (sheetName === "D.W.O") {
                const result = await processDWOSheet(ws);
                parsedRowsDWO = result.parsedRows;
                dwoHeaderFound = result.headerFound;
                dwoSheetName = sheetName;
            } else if (sheetName === "AOP DEL. & RCVD" || sheetName === "AOP DEL & RCVD") {
                const result = await processAOPDeliverySheet(ws);
                parsedRowsAOPDel = result.parsedRows;
                aopDelHeaderFound = result.headerFound;
                aopDelSheetName = sheetName;
            } else if (sheetName === "YARN & GREY RCVD" || sheetName === "YARN GREY RCVD") {
                const result = await processYarnGreyRcvdSheet(ws);
                parsedRowsYarnGreyRcvd = result.parsedRows;
                yarnGreyRcvdHeaderFound = result.headerFound;
                yarnGreyRcvdSheetName = sheetName;
            } else if (sheetName === "DYEING GREY DEL. & RCVD" || sheetName === "DYEING GREY DELIVERY") {
                const result = await processDyeingGreyDeliverySheet(ws);
                parsedRowsDyeingGreyDelivery = result.parsedRows;
                dyeingGreyDeliveryHeaderFound = result.headerFound;
                dyeingGreyDeliverySheetName = sheetName;
            } else if (sheetName === "YARN STOCK") {
                const result = await processYarnStockSheet(ws);
                parsedRowsYarnStock = result.parsedRows;
                yarnStockHeaderFound = result.headerFound;
                yarnStockSheetName = sheetName;
            } else if (sheetName === "YD STOCK") {
                const result = await processYdStockSheet(ws);
                parsedRowsYdStock = result.parsedRows;
                ydStockHeaderFound = result.headerFound;
                ydStockSheetName = sheetName;
            } else {
                // Prefer the named SUMMARY sheet. If ExcelJS exposes a
                // fallback name such as "Sheet1", use the strict row-8
                // SUMMARY header signature instead.
                const normalizedName = normalizeSheetName(sheetName);
                const isNamedSummary =
                    normalizedName === FIX_ASSET_SUMMARY_NAME;

                const result = await processFixAssetSummarySheet(ws);

                if (result.headerFound) {
                    const candidatePriority = isNamedSummary ? 2 : 1;

                    if (candidatePriority > fixAssetSummaryPriority) {
                        parsedRowsFixAssetSummary = result.parsedRows;
                        fixAssetSummaryHeaderFound = true;
                        fixAssetSummarySheetName =
                            sheetName || "(detected by SUMMARY headers)";
                        fixAssetSummaryPriority = candidatePriority;

                        console.log(
                            ` FIX ASSET SUMMARY selected: "${fixAssetSummarySheetName}" ` +
                            `(${result.parsedRows.length} rows)`
                        );
                    }
                }

            }
        }

        console.log("📄 Sheets in workbook:", sheetsSeen.join(" | "));
        if (fixAssetSummaryHeaderFound) {
            console.log(
                `🏭 FIX ASSET SUMMARY sheet used: "${fixAssetSummarySheetName}" ` +
                `(${parsedRowsFixAssetSummary.length} rows)`
            );
        }

        if (!styleReqHeaderFound && !kwoHeaderFound && !awoHeaderFound && !dwoHeaderFound &&
            !aopDelHeaderFound && !yarnGreyRcvdHeaderFound && !dyeingGreyDeliveryHeaderFound &&
            !yarnStockHeaderFound && !ydStockHeaderFound && !fixAssetSummaryHeaderFound) {
            res.status(400).json({
                error: "Could not locate a valid header row in the Excel file.",
                sheetsSeen,
            });
            return;
        }

        const jobId = randomUUID();
        const parseTime = Date.now() - startTime;

        res.send({
            success: true,
            jobId,
            fileName: req.file.originalname || req.file.filename,
            parseTimeMs: parseTime,
            styleRequirement: { sheetName: styleReqSheetName, found: styleReqHeaderFound, totalRows: parsedRows.length },
            kwo: { sheetName: kwoSheetName, found: kwoHeaderFound, totalRows: parsedRowsKWO.length },
            awo: { sheetName: awoSheetName, found: awoHeaderFound, totalRows: parsedRowsAWO.length },
            dwo: { sheetName: dwoSheetName, found: dwoHeaderFound, totalRows: parsedRowsDWO.length },
            aopDel: { sheetName: aopDelSheetName, found: aopDelHeaderFound, totalRows: parsedRowsAOPDel.length },
            yarnGreyRcvd: { sheetName: yarnGreyRcvdSheetName, found: yarnGreyRcvdHeaderFound, totalRows: parsedRowsYarnGreyRcvd.length },
            dyeingGreyDelivery: { sheetName: dyeingGreyDeliverySheetName, found: dyeingGreyDeliveryHeaderFound, totalRows: parsedRowsDyeingGreyDelivery.length },
            yarnStock: { sheetName: yarnStockSheetName, found: yarnStockHeaderFound, totalRows: parsedRowsYarnStock.length },
            ydStock: { sheetName: ydStockSheetName, found: ydStockHeaderFound, totalRows: parsedRowsYdStock.length },
            // New SUMMARY response key.
            fixAssetSummary: {
                sheetName: fixAssetSummarySheetName,
                found: fixAssetSummaryHeaderFound,
                totalRows: parsedRowsFixAssetSummary.length,
            },

            // Backward compatibility: older frontend code expects this key.
            // Keep it until the frontend has been migrated deliberately.
            fixAssetMovement: {
                sheetName: fixAssetSummarySheetName,
                found: fixAssetSummaryHeaderFound,
                totalRows: parsedRowsFixAssetSummary.length,
            },
        });

        // ── Background: SEQUENTIAL upload processing (Prevents RAM Crashes) ─────────────────
        (async () => {
            try {
                if (styleReqHeaderFound && parsedRows.length > 0) {
                    await uploadDataFromFile(parsedRows, jobId);
                    console.log(`[${jobId}] Style Requirement done.`);
                    parsedRows = [];
                }
                if (kwoHeaderFound && parsedRowsKWO.length > 0) {
                    await uploadKWODataFromFile(parsedRowsKWO, jobId);
                    console.log(`[${jobId}] K.W.O done.`);
                    parsedRowsKWO = [];
                }
                if (awoHeaderFound && parsedRowsAWO.length > 0) {
                    await uploadAOWDataFromFile(parsedRowsAWO, jobId);
                    console.log(`[${jobId}] A.W.O done.`);
                    parsedRowsAWO = [];
                }
                if (dwoHeaderFound && parsedRowsDWO.length > 0) {
                    await uploadDYEINGDataFromFile(parsedRowsDWO, jobId);
                    console.log(` [${jobId}] D.W.O done.`);
                    parsedRowsDWO = [];
                }
                if (aopDelHeaderFound && parsedRowsAOPDel.length > 0) {
                    await uploadAopDeliveryDataFromFile(parsedRowsAOPDel, jobId);
                    console.log(`[${jobId}] AOP DEL. & RCVD done.`);
                    parsedRowsAOPDel = [];
                }
                if (yarnGreyRcvdHeaderFound && parsedRowsYarnGreyRcvd.length > 0) {
                    await uploadYarnGreyRcvdDataFromFile(parsedRowsYarnGreyRcvd, jobId);
                    console.log(`[${jobId}] YARN & GREY RCVD done.`);
                    parsedRowsYarnGreyRcvd = [];
                }
                if (dyeingGreyDeliveryHeaderFound && parsedRowsDyeingGreyDelivery.length > 0) {
                    await uploadDyeingGreyDeliveryDataFromFile(parsedRowsDyeingGreyDelivery, jobId);
                    console.log(`[${jobId}] DYEING GREY DEL. & RCVD done.`);
                    parsedRowsDyeingGreyDelivery = [];
                }

                if ((yarnStockHeaderFound && parsedRowsYarnStock.length > 0) || (ydStockHeaderFound && parsedRowsYdStock.length > 0)) {
                    const createdBy = Number((req as any).user?.userId) || 0; // Default to 0 if not available
                    await uploadYarnAndYdStockData(parsedRowsYarnStock, parsedRowsYdStock, jobId, createdBy);
                    console.log(`[${jobId}] YARN & YD STOCK done.`);
                    parsedRowsYarnStock = [];
                    parsedRowsYdStock = [];
                }

                if (
                    fixAssetSummaryHeaderFound &&
                    parsedRowsFixAssetSummary.length > 0
                ) {
                    const userId = Number((req as any).user?.userId) || 0; // Default to 0 if not available
                    const workingStation = req.user?.workingStation || "Unknown"; // Default to "Unknown" if not available

                    console.log("working station", workingStation);

                    await uploadFixAssetSummaryDataFromFile(
                        parsedRowsFixAssetSummary,
                        jobId,
                        userId,
                        workingStation
                    );

                    console.log(
                        `[${jobId}] FIX ASSET SUMMARY done.`
                    );

                    parsedRowsFixAssetSummary = [];
                }

                console.log(`🎉 [${jobId}] All background uploads completed.`);
            } catch (err: unknown) {
                console.error("❌ Background upload processing failed:", err);
            }
        })();
    } catch (error) {
        console.error("Error parsing Excel:", error);
        const errorMessage = error instanceof Error ? error.message : "Unknown error";
        res.status(500).json({ error: "Failed to parse Excel file", details: errorMessage });
    }
};