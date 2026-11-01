'use client';

import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  parseUnshippedTxt,
  expandOrderToCsvLines,
  sortCsvRows,
  csvRowsToCsvString,
  CSV_TEMPLATE_OPTIONS,
  generateMultiUnitReportTxt,
  buildTrackingNumbersCsv,
  sanitizeFilename,
  selectPdfEntriesForCombine,
  type ParsedOrderRow,
  type CsvOutputRow,
  type CsvTemplate,
  type MasterRefEntry,
} from '@/lib/orderHub/orderHubUtils';
import {
  getDefaultFromAddress,
  setDefaultFromAddress,
  validateFromAddress,
  type DefaultFromAddress,
} from '@/lib/shippingStorage';
import { parseTrackingFile } from '@/lib/orderHub/parseTrackingFile';
import { normalizeState, normalizeZip } from '@/lib/addressNormalize';
import { capMaxQtyByWeight } from '@/lib/packing';
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import { toWinAnsiSafe, toAsciiOnly } from '@/lib/pdfText';
import JSZip from 'jszip';
import './OrderHub.css';

const BULK_CONFIRM_BASE = 'https://sellercentral.amazon.com/orders-v3/bulk-confirm-shipment';
const BULK_CONFIRM_CHUNK_SIZE = 50;

/**
 * After a tracking save, re-read GET /api/tracking-numbers (the exact query the Tracking page
 * runs) and confirm the session is listed. Returns the visible count on success, or the reason
 * the check could not be satisfied so the user can report something concrete.
 */
async function verifyTrackingBatchVisible(
  batchId: string | null
): Promise<{ ok: true; count: number } | { ok: false; reason: string }> {
  if (!batchId) return { ok: false, reason: 'The server did not return a session id.' };
  try {
    const res = await fetch('/api/tracking-numbers', {
      headers: { Accept: 'application/json' },
      cache: 'no-store',
    });
    const isJson = (res.headers.get('content-type') || '').includes('application/json');
    if (!isJson) return { ok: false, reason: `Tracking list returned HTTP ${res.status} (not JSON).` };
    const data: {
      error?: string;
      code?: string;
      batches?: { id?: string; tracking_count?: number; rows?: unknown[] }[];
      meta?: { numberCount?: number; batchCount?: number };
    } = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        ok: false,
        reason: `Tracking list returned HTTP ${res.status}: ${data.error || 'unknown error'}${
          data.code ? ` [${data.code}]` : ''
        }.`,
      };
    }
    const batch = (data.batches ?? []).find((b) => b.id === batchId);
    if (!batch) {
      const meta = data.meta;
      const counts =
        meta && typeof meta.numberCount === 'number'
          ? ` The list has ${meta.batchCount ?? 0} session(s) and ${meta.numberCount} number(s) for this account.`
          : '';
      return { ok: false, reason: `Session ${batchId.slice(0, 8)} is not in the list.${counts}` };
    }
    const count =
      typeof batch.tracking_count === 'number'
        ? batch.tracking_count
        : Array.isArray(batch.rows)
          ? batch.rows.length
          : 0;
    if (count === 0) {
      return { ok: false, reason: 'The session is listed but contains 0 tracking numbers.' };
    }
    return { ok: true, count };
  } catch (err) {
    return {
      ok: false,
      reason: `Could not re-read the Tracking list (${err instanceof Error ? err.message : String(err)}).`,
    };
  }
}

/** Smaller than WeShop (20/23) so long product titles fit on label header pages. */
const HEADER_FONT_SIZE = 13;
const HEADER_MARGIN = 28;

type MeasurableFont = { widthOfTextAtSize: (text: string, size: number) => number };

/**
 * Wrap header text on word boundaries using real font metrics. Words longer than
 * a full line are split by character as a last resort.
 *
 * Input is sanitized for WinAnsi first: StandardFonts throw from
 * `widthOfTextAtSize` (and later `drawText`) on any character they cannot encode.
 */
function wrapTextToWidth(
  text: string,
  font: MeasurableFont,
  fontSize: number,
  maxWidth: number
): string[] {
  const normalized = toWinAnsiSafe(text || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized) return [''];

  const fits = (candidate: string) => font.widthOfTextAtSize(candidate, fontSize) <= maxWidth;

  const splitLongWord = (word: string): string[] => {
    const parts: string[] = [];
    let current = '';
    for (const char of word) {
      if (current && !fits(current + char)) {
        parts.push(current);
        current = char;
      } else {
        current += char;
      }
    }
    if (current) parts.push(current);
    return parts;
  };

  const lines: string[] = [];
  let line = '';

  for (const word of normalized.split(' ')) {
    const candidate = line ? `${line} ${word}` : word;
    if (fits(candidate)) {
      line = candidate;
      continue;
    }
    if (line) {
      lines.push(line);
      line = '';
    }
    if (fits(word)) {
      line = word;
      continue;
    }
    const chunks = splitLongWord(word);
    lines.push(...chunks.slice(0, -1));
    line = chunks[chunks.length - 1] ?? '';
  }

  if (line) lines.push(line);
  return lines.length > 0 ? lines : [''];
}

type HeaderFonts = { bold: PDFFont; regular: PDFFont };

/**
 * Draw the per-product header page that precedes each product's labels in the
 * Step 2 zip. `multiUnitNames` maps units-per-box (>1) to buyer names; null means
 * every order for this product is a single unit.
 *
 * `clean` is applied to every string before it reaches the font. The caller passes
 * `toWinAnsiSafe` normally and `toAsciiOnly` as a retry if encoding still throws.
 */
function drawLabelHeaderPage(
  headerPage: PDFPage,
  fonts: HeaderFonts,
  productName: string,
  multiUnitNames: Record<number, string[]> | null,
  clean: (text: string) => string
): void {
  const { bold, regular } = fonts;
  const { width, height } = headerPage.getSize();
  const fontSize = HEADER_FONT_SIZE;
  const lineHeight = fontSize + 3;
  const left = HEADER_MARGIN;
  const maxTextWidth = width - left * 2;
  const black = rgb(0, 0, 0);
  let y = height - 48;

  for (const line of wrapTextToWidth(clean(`Product: ${productName}`), bold, fontSize, maxTextWidth)) {
    headerPage.drawText(clean(line), { x: left, y, size: fontSize, font: bold, color: black });
    y -= lineHeight;
  }
  y -= lineHeight;

  if (multiUnitNames) {
    const units = Object.keys(multiUnitNames)
      .map(Number)
      .sort((a, b) => b - a);
    const lines: string[] = [];
    for (const u of units) {
      lines.push(`${u} pack:`);
      for (const name of multiUnitNames[u]) lines.push(name);
      lines.push('');
    }
    const restLines = wrapTextToWidth(
      clean('The rest of the labels are 1 unit orders'),
      regular,
      fontSize,
      maxTextWidth
    );
    const continuationLines = wrapTextToWidth(
      clean('... (continued in multi-unit-report.txt)'),
      regular,
      fontSize,
      maxTextWidth
    );
    const restHeight = (restLines.length + 1) * lineHeight;
    const reservedHeight = restHeight + continuationLines.length * lineHeight;
    let truncated = false;
    for (const rawLine of lines) {
      for (const line of wrapTextToWidth(clean(rawLine), regular, fontSize, maxTextWidth)) {
        if (y - reservedHeight < 28) {
          truncated = true;
          break;
        }
        if (line.length > 0) {
          headerPage.drawText(clean(line), { x: left, y, size: fontSize, font: regular, color: black });
        }
        y -= lineHeight;
      }
      if (truncated) break;
    }
    if (truncated) {
      for (const line of continuationLines) {
        if (y - restHeight < 28) break;
        headerPage.drawText(clean(line), { x: left, y, size: fontSize, font: regular, color: black });
        y -= lineHeight;
      }
    }
    y -= lineHeight;
    for (const line of restLines) {
      if (y < 28) break;
      headerPage.drawText(clean(line), { x: left, y, size: fontSize, font: regular, color: black });
      y -= lineHeight;
    }
  } else {
    for (const line of wrapTextToWidth(clean('Single-unit labels'), regular, fontSize, maxTextWidth)) {
      headerPage.drawText(clean(line), { x: left, y, size: fontSize, font: regular, color: black });
      y -= lineHeight;
    }
  }
}

function getUniqueOrderIds(rows: ParsedOrderRow[]): string[] {
  const ids: string[] = [];
  const seen: Record<string, boolean> = {};
  for (const row of rows) {
    const id = row.orderId;
    if (id && !seen[id]) {
      seen[id] = true;
      ids.push(id);
    }
  }
  return ids;
}

function filterByMinOrders(
  rows: ParsedOrderRow[],
  minOrders: number
): { filtered: ParsedOrderRow[]; omittedCount: number } {
  if (minOrders <= 0) return { filtered: rows, omittedCount: 0 };
  const countBySku: Record<string, number> = {};
  for (const r of rows) {
    const sku = r.sku.trim();
    countBySku[sku] = (countBySku[sku] || 0) + 1;
  }
  const filtered = rows.filter((o) => (countBySku[o.sku.trim()] || 0) >= minOrders);
  return { filtered, omittedCount: rows.length - filtered.length };
}

function dbRowToEntry(r: {
  asin: string | null;
  sku: string;
  weight_lb: number | null;
  max_qty_per_box: number | null;
  product_name: string | null;
}): MasterRefEntry | null {
  if (r.weight_lb == null || r.max_qty_per_box == null) return null;
  return {
    sku: r.sku,
    asin: r.asin || undefined,
    weight: Number(r.weight_lb),
    maxQtyPerBox: capMaxQtyByWeight(Number(r.max_qty_per_box), Number(r.weight_lb)),
    productName: r.product_name ?? undefined,
  };
}

/** ASIN is optional: SKU is the master reference identity. */
async function persistMasterEntry(entry: MasterRefEntry) {
  const res = await fetch('/api/master-reference', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      rows: [
        {
          asin: entry.asin ?? '',
          sku: entry.sku,
          weight_lb: entry.weight,
          max_qty_per_box: entry.maxQtyPerBox,
          product_name: entry.productName ?? null,
        },
      ],
    }),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(json?.error || 'Failed to save master reference');
  }
}

export default function OrderHub() {
  const [fromAddress, setFromAddress] = useState({
    fromName: '',
    fromStreet1: '',
    fromStreet2: '',
    fromCity: '',
    fromState: '',
    fromZip: '',
  });
  const [fromSaved, setFromSaved] = useState(false);
  const [masterRef, setMasterRef] = useState<MasterRefEntry[]>([]);
  const [asinBySku, setAsinBySku] = useState<Record<string, string>>({});
  const [loadingRef, setLoadingRef] = useState(true);
  const [csvRows, setCsvRows] = useState<CsvOutputRow[] | null>(null);
  const [convertSummary, setConvertSummary] = useState<{
    orders: number;
    boxes: number;
    unknownResolved: number;
    ordersFilteredOut?: number;
  } | null>(null);
  const [minOrdersFilter, setMinOrdersFilter] = useState(0);
  const [fileOrderOnly, setFileOrderOnly] = useState(false);
  const [csvTemplate, setCsvTemplate] = useState<CsvTemplate>('simple-shipping');
  const [combineIntoOnePdf, setCombineIntoOnePdf] = useState(false);
  const [missingSkuModal, setMissingSkuModal] = useState<{
    sku: string;
    productName: string;
    asin?: string;
    order: ParsedOrderRow;
    resolve: (ref: MasterRefEntry) => Promise<void>;
    keepaTried?: boolean;
    keepaMsg?: string;
  } | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);
  const [pdfError, setPdfError] = useState<string | null>(null);
  const [combineZipError, setCombineZipError] = useState<string | null>(null);
  const [trackingTxtError, setTrackingTxtError] = useState<string | null>(null);
  const [trackingSaveStatus, setTrackingSaveStatus] = useState<string | null>(null);
  const [trackingSaving, setTrackingSaving] = useState(false);
  // Last payload we tried to save, so a failed save (expired session, paused DB…) can be retried
  // without re-uploading the file.
  const [pendingTrackingSave, setPendingTrackingSave] = useState<{
    rows: { tracking_number: string; recipient_name: string | null }[];
    label: string;
  } | null>(null);
  const [pdfProcessing, setPdfProcessing] = useState(false);
  const [combineZipProcessing, setCombineZipProcessing] = useState(false);
  const [apiError, setApiError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [highQtyConfirmModal, setHighQtyConfirmModal] = useState<Array<{
    sku: string;
    productName: string;
    qty: number;
  }> | null>(null);
  const [bulkConfirmOrderIds, setBulkConfirmOrderIds] = useState<string[] | null>(null);
  const unshippedFileRef = useRef<HTMLInputElement>(null);
  const labelsPdfRef = useRef<HTMLInputElement>(null);
  const labelsZipRef = useRef<HTMLInputElement>(null);
  const trackingTxtRef = useRef<HTMLInputElement>(null);
  // Tracking batch for the current workflow session; reset whenever a new order file starts.
  const trackingBatchIdRef = useRef<string | null>(null);
  const pendingConversionOrderRowsRef = useRef<ParsedOrderRow[] | null>(null);
  const pendingConversionOmittedRef = useRef<number>(0);
  const masterRefRef = useRef(masterRef);
  masterRefRef.current = masterRef;

  const showToast = useCallback((message: string) => {
    setToast(message);
    setTimeout(() => setToast(null), 4000);
  }, []);

  useEffect(() => {
    const { data, valid } = getDefaultFromAddress();
    setFromAddress(data);
    if (!valid) showToast('Saved address was invalid; form reset.');
  }, [showToast]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoadingRef(true);
      try {
        const res = await fetch('/api/master-reference');
        const json = await res.json();
        if (!res.ok) throw new Error(json.error || 'Failed to load master reference');
        const entries: MasterRefEntry[] = [];
        const map: Record<string, string> = {};
        for (const r of json.rows || []) {
          if (r.asin) map[r.sku.trim()] = r.asin;
          const e = dbRowToEntry(r);
          if (e) entries.push(e);
        }
        if (!cancelled) {
          setMasterRef(entries);
          setAsinBySku(map);
        }
      } catch (err: unknown) {
        if (!cancelled) {
          setApiError(err instanceof Error ? err.message : 'Failed to load master reference');
        }
      } finally {
        if (!cancelled) setLoadingRef(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const saveFromAddress = () => {
    setApiError(null);
    const data: DefaultFromAddress = {
      fromName: fromAddress.fromName.trim(),
      fromStreet1: fromAddress.fromStreet1.trim(),
      fromStreet2: fromAddress.fromStreet2.trim(),
      fromCity: fromAddress.fromCity.trim(),
      fromState: normalizeState(fromAddress.fromState),
      fromZip: normalizeZip(fromAddress.fromZip),
    };
    const { valid } = validateFromAddress(data);
    if (!valid) {
      setApiError('Invalid address data.');
      return;
    }
    setDefaultFromAddress(data);
    setFromAddress(data);
    setFromSaved(true);
    showToast('From address saved.');
    setTimeout(() => setFromSaved(false), 2000);
  };

  const refBySku = useCallback((): Record<string, MasterRefEntry> => {
    const out: Record<string, MasterRefEntry> = {};
    masterRefRef.current.forEach((r) => {
      out[r.sku.trim()] = r;
    });
    return out;
  }, []);

  const addToMasterRef = useCallback(async (entry: MasterRefEntry) => {
    await persistMasterEntry(entry);
    setMasterRef((prev) => {
      const next = prev.filter((e) => e.sku !== entry.sku);
      next.push(entry);
      next.sort((a, b) => a.sku.localeCompare(b.sku));
      return next;
    });
    if (entry.asin) {
      setAsinBySku((p) => ({ ...p, [entry.sku.trim()]: entry.asin! }));
    }
  }, []);

  const tryKeepaEnrich = async (
    sku: string,
    productName: string,
    asinHint?: string
  ): Promise<MasterRefEntry | null> => {
    const asin = (asinHint || asinBySku[sku.trim()] || '').trim().toUpperCase();
    if (!asin) return null;
    try {
      const res = await fetch('/api/keepa/enrich', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ asins: [asin] }),
      });
      const json = await res.json();
      const result = json.results?.[0];
      if (!result || result.error) {
        return null;
      }
      if (result.weightLb == null || result.maxQtyPerBox == null) {
        return null;
      }
      return {
        sku,
        asin,
        weight: result.weightLb,
        maxQtyPerBox: result.maxQtyPerBox,
        productName: result.productName || productName,
      };
    } catch {
      return null;
    }
  };

  const runConversion = useCallback(
    (orderRows: ParsedOrderRow[]) => {
      const refMap = refBySku();
      const from = {
        fromName: fromAddress.fromName.trim(),
        fromAddress1: fromAddress.fromStreet1.trim(),
        fromAddress2: fromAddress.fromStreet2.trim(),
        fromCity: fromAddress.fromCity.trim(),
        fromState: normalizeState(fromAddress.fromState),
        fromZip: normalizeZip(fromAddress.fromZip),
      };

      let allLines: CsvOutputRow[] = [];
      let unknownResolved = 0;
      let index = 0;

      const finish = () => {
        const uniqueOrderIds = getUniqueOrderIds(orderRows);
        const omitted = pendingConversionOmittedRef.current;
        setCsvRows(fileOrderOnly ? allLines : sortCsvRows(allLines));
        setConvertSummary({
          orders: orderRows.length,
          boxes: allLines.length,
          unknownResolved,
          ...(omitted > 0 ? { ordersFilteredOut: omitted } : {}),
        });
        setBulkConfirmOrderIds(uniqueOrderIds.length > 0 ? uniqueOrderIds : null);
      };

      const processNext = async () => {
        if (index >= orderRows.length) {
          finish();
          return;
        }
        const order = orderRows[index];
        let ref = refMap[order.sku.trim()];

        if (!ref || !ref.weight || !ref.maxQtyPerBox) {
          const asin = asinBySku[order.sku.trim()];
          const enriched = await tryKeepaEnrich(order.sku, order.productName, asin);
          if (enriched) {
            try {
              await addToMasterRef(enriched);
              refMap[enriched.sku.trim()] = enriched;
              unknownResolved++;
              allLines = allLines.concat(expandOrderToCsvLines(order, enriched, from));
              index++;
              processNext();
              return;
            } catch (err: unknown) {
              setApiError(err instanceof Error ? err.message : 'Failed to save master reference');
            }
          }

          setMissingSkuModal({
            sku: order.sku,
            productName: order.productName,
            asin,
            order,
            keepaTried: Boolean(asin),
            keepaMsg: asin
              ? 'Keepa could not fill weight/max qty (missing dims or API). Enter manually.'
              : 'No ASIN on file for this SKU. Add ASIN in Settings or enter weight/max manually.',
            resolve: async (newRef) => {
              try {
                await addToMasterRef(newRef);
              } catch (err: unknown) {
                const message =
                  err instanceof Error ? err.message : 'Failed to save master reference';
                setApiError(message);
                // Rethrow so the modal stays open and shows the failure inline.
                throw new Error(message);
              }
              setApiError(null);
              refMap[newRef.sku.trim()] = newRef;
              unknownResolved++;
              allLines = allLines.concat(expandOrderToCsvLines(order, newRef, from));
              index++;
              setMissingSkuModal(null);
              processNext();
            },
          });
          return;
        }

        allLines = allLines.concat(expandOrderToCsvLines(order, ref, from));
        index++;
        processNext();
      };

      void processNext();
    },
    [fromAddress, refBySku, addToMasterRef, fileOrderOnly, asinBySku]
  );

  const handleUnshippedFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    setParseError(null);
    setCsvRows(null);
    setConvertSummary(null);
    setBulkConfirmOrderIds(null);
    trackingBatchIdRef.current = null;
    setTrackingTxtError(null);
    setTrackingSaveStatus(null);
    setPendingTrackingSave(null);
    if (!file) return;
    const text = await file.text();
    const { rows: orderRows, missingColumns } = parseUnshippedTxt(text);
    if (missingColumns.length > 0) {
      setParseError(`Missing required columns: ${missingColumns.join(', ')}`);
      return;
    }
    if (orderRows.length === 0) {
      setParseError('No valid order rows found.');
      return;
    }

    const { filtered: orderRowsToConvert, omittedCount } = filterByMinOrders(
      orderRows,
      minOrdersFilter
    );
    pendingConversionOmittedRef.current = omittedCount;

    if (orderRowsToConvert.length === 0) {
      setParseError(
        `No orders left after filtering. All products have fewer than ${minOrdersFilter} order(s).`
      );
      return;
    }

    const highQtyOrders = orderRowsToConvert.filter((o) => o.qty > 4);
    if (highQtyOrders.length > 0) {
      setHighQtyConfirmModal(
        highQtyOrders.map((o) => ({ sku: o.sku, productName: o.productName, qty: o.qty }))
      );
      pendingConversionOrderRowsRef.current = orderRowsToConvert;
      return;
    }

    runConversion(orderRowsToConvert);
  };

  const downloadCsv = () => {
    if (!csvRows || csvRows.length === 0) return;
    const csv = csvRowsToCsvString(csvRows, csvTemplate);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const prefix =
      csvTemplate === 'simple-shipping'
        ? fileOrderOnly
          ? 'orders-file-order-'
          : 'orders-'
        : fileOrderOnly
          ? 'sortcerer-file-order-'
          : 'sortcerer-';
    a.download = `${prefix}${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleLabelsPdf = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    setPdfError(null);
    setPdfProcessing(true);
    if (!file || !csvRows?.length) {
      setPdfError('Generate and download CSV first, then upload the labels PDF.');
      setPdfProcessing(false);
      return;
    }
    try {
      const buf = await file.arrayBuffer();
      const pdf = await PDFDocument.load(buf);
      const pageCount = pdf.getPageCount();
      if (pageCount !== csvRows.length) {
        setPdfError(
          `PDF has ${pageCount} pages but CSV has ${csvRows.length} rows. They must match (one label per row in the same order).`
        );
        setPdfProcessing(false);
        return;
      }
      const productPdfs: Array<{ fileName: string; pdfBytes: Uint8Array }> = [];
      const bySku: Record<string, { pageIndices: number[]; hasMultiUnit: boolean }> = {};
      csvRows.forEach((row, idx) => {
        const key = row.sku.trim();
        if (!bySku[key]) bySku[key] = { pageIndices: [], hasMultiUnit: false };
        bySku[key].pageIndices.push(idx);
        if (row.unitsInThisBox > 1) bySku[key].hasMultiUnit = true;
      });
      const usedZipNames = new Set<string>();
      for (const sku of Object.keys(bySku).sort()) {
        const { pageIndices, hasMultiUnit } = bySku[sku];
        const productName = csvRows[pageIndices[0]].productName || sku;
        const newPdf = await PDFDocument.create();
        const sourcePage = pdf.getPage(pageIndices[0]);
        const { width, height } = sourcePage.getSize();

        const fonts: HeaderFonts = {
          bold: await newPdf.embedFont(StandardFonts.HelveticaBold),
          regular: await newPdf.embedFont(StandardFonts.Helvetica),
        };

        let multiUnitNames: Record<number, string[]> | null = null;
        if (hasMultiUnit) {
          multiUnitNames = {};
          for (const i of pageIndices) {
            const row = csvRows[i];
            if (row.unitsInThisBox <= 1) continue;
            if (!multiUnitNames[row.unitsInThisBox]) multiUnitNames[row.unitsInThisBox] = [];
            multiUnitNames[row.unitsInThisBox].push((row.toName || '').trim());
          }
        }

        // Header text is sanitized for WinAnsi (Helvetica cannot encode e.g. "ō").
        // If encoding still throws, redraw the page with ASCII-only text instead of
        // aborting the whole run.
        let headerPage = newPdf.addPage([width, height]);
        try {
          drawLabelHeaderPage(headerPage, fonts, productName, multiUnitNames, toWinAnsiSafe);
        } catch (headerErr) {
          console.warn(
            `[OrderHub] Could not encode header text for product "${productName}" (sku ${sku}); retrying with ASCII-only text.`,
            headerErr
          );
          newPdf.removePage(newPdf.getPageCount() - 1);
          headerPage = newPdf.addPage([width, height]);
          drawLabelHeaderPage(headerPage, fonts, productName, multiUnitNames, toAsciiOnly);
        }

        for (const i of pageIndices) {
          const [copiedPage] = await newPdf.copyPages(pdf, [i]);
          newPdf.addPage(copiedPage);
        }
        const pdfBytes = await newPdf.save();
        const baseStem = sanitizeFilename(productName);
        let n = 0;
        let fileName: string;
        while (true) {
          const stem = n === 0 ? baseStem : sanitizeFilename(`${productName}-${n}`);
          fileName = hasMultiUnit ? `*${stem}.pdf` : `${stem}.pdf`;
          if (!usedZipNames.has(fileName)) break;
          n++;
        }
        usedZipNames.add(fileName);
        productPdfs.push({ fileName, pdfBytes });
      }

      if (combineIntoOnePdf) {
        const orderedNames = selectPdfEntriesForCombine(productPdfs.map((p) => p.fileName));
        const bytesByName = new Map(productPdfs.map((p) => [p.fileName, p.pdfBytes]));
        const combined = await PDFDocument.create();
        for (const name of orderedNames) {
          const bytes = bytesByName.get(name);
          if (!bytes) continue;
          const src = await PDFDocument.load(bytes);
          const pages = await combined.copyPages(src, src.getPageIndices());
          for (const page of pages) combined.addPage(page);
        }
        const outBytes = await combined.save();
        const blob = new Blob([Uint8Array.from(outBytes)], { type: 'application/pdf' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `sortcerer-combined-${new Date().toISOString().slice(0, 10)}.pdf`;
        a.click();
        URL.revokeObjectURL(url);
        showToast(`Downloaded combined PDF (${orderedNames.length} product file(s)).`);
      } else {
        const zip = new JSZip();
        for (const { fileName, pdfBytes } of productPdfs) {
          zip.file(fileName, Uint8Array.from(pdfBytes));
        }
        zip.file('multi-unit-report.txt', generateMultiUnitReportTxt(csvRows));
        const zipBlob = await zip.generateAsync({ type: 'blob' });
        const url = URL.createObjectURL(zipBlob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `sortcerer-labels-${new Date().toISOString().slice(0, 10)}.zip`;
        a.click();
        URL.revokeObjectURL(url);
      }
    } catch (err: unknown) {
      setPdfError(err instanceof Error ? err.message : 'Failed to process PDF.');
    }
    setPdfProcessing(false);
  };

  const handleCombineLabelsZip = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    setCombineZipError(null);
    if (!file) return;
    setCombineZipProcessing(true);
    try {
      const buf = await file.arrayBuffer();
      const zip = await JSZip.loadAsync(buf);
      const entryNames = Object.keys(zip.files).filter((name) => !zip.files[name].dir);
      const pdfPaths = selectPdfEntriesForCombine(entryNames);
      if (pdfPaths.length === 0) {
        setCombineZipError(
          'No PDF files found in the ZIP. (Non-PDFs like multi-unit-report.txt are skipped.)'
        );
        setCombineZipProcessing(false);
        return;
      }
      const combined = await PDFDocument.create();
      for (const path of pdfPaths) {
        const bytes = await zip.files[path].async('uint8array');
        const src = await PDFDocument.load(bytes);
        const pages = await combined.copyPages(src, src.getPageIndices());
        for (const page of pages) combined.addPage(page);
      }
      const outBytes = await combined.save();
      const blob = new Blob([Uint8Array.from(outBytes)], { type: 'application/pdf' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `sortcerer-combined-${new Date().toISOString().slice(0, 10)}.pdf`;
      a.click();
      URL.revokeObjectURL(url);
      showToast(`Combined ${pdfPaths.length} PDF(s) into one file.`);
    } catch (err: unknown) {
      setCombineZipError(err instanceof Error ? err.message : 'Failed to combine ZIP PDFs.');
    }
    setCombineZipProcessing(false);
  };

  /**
   * POST tracking numbers to /api/tracking-numbers and show the outcome inline (sticky) and as a
   * toast. Returns true on success. Treats a non-JSON / redirected response as a failure: a
   * redirect to /login or /billing comes back as a 200 HTML page, which used to be mistaken for
   * a successful save.
   */
  const saveTrackingRows = useCallback(
    async (
      rows: { tracking_number: string; recipient_name: string | null }[],
      label: string,
      prefix = ''
    ): Promise<boolean> => {
      setTrackingSaving(true);
      setTrackingTxtError(null);
      setTrackingSaveStatus(`${prefix}Saving ${rows.length} tracking number(s) to Tracking…`);
      const fail = (message: string) => {
        setPendingTrackingSave({ rows, label });
        setTrackingSaveStatus(null);
        setTrackingTxtError(
          `${prefix}Tracking numbers were NOT saved to Tracking: ${message} Use "Retry save" below once that is fixed.`
        );
        showToast(`${prefix}Saving tracking numbers failed: ${message}`);
        setTrackingSaving(false);
        return false;
      };
      try {
        const res = await fetch('/api/tracking-numbers', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            rows,
            // Every tracking file uploaded in this workflow session lands in the same batch.
            batch_id: trackingBatchIdRef.current ?? undefined,
            label,
          }),
        });
        const contentType = res.headers.get('content-type') || '';
        const isJson = contentType.includes('application/json');
        const data: {
          error?: string;
          code?: string;
          upserted?: number;
          saved?: number;
          moved?: number;
          batch?: { id?: string };
          batch_id?: string;
        } = isJson ? await res.json().catch(() => ({})) : {};
        if (res.redirected || !isJson) {
          const target = (() => {
            try {
              return new URL(res.url).pathname;
            } catch {
              return '';
            }
          })();
          if (target.startsWith('/login')) {
            return fail('Your session has expired. Sign in again in another tab, then retry.');
          }
          if (target.startsWith('/billing')) {
            return fail('Your Sortcerer subscription is not active. Renew in Billing, then retry.');
          }
          return fail(
            `The server did not return a JSON response (HTTP ${res.status}${target ? ` from ${target}` : ''}).`
          );
        }
        if (!res.ok) {
          const code = data.code ? ` [${data.code}]` : '';
          return fail(`${data.error || `HTTP ${res.status} ${res.statusText}`.trim()}${code}`);
        }
        const savedBatchId: unknown = data.batch?.id ?? data.batch_id;
        if (typeof savedBatchId === 'string' && savedBatchId) {
          trackingBatchIdRef.current = savedBatchId;
        }
        const total = typeof data.upserted === 'number' ? data.upserted : rows.length;
        const saved = typeof data.saved === 'number' ? data.saved : total;
        const moved = typeof data.moved === 'number' ? data.moved : 0;
        const detail =
          moved > 0
            ? ` (${saved} new, ${moved} already saved earlier and moved into this session)`
            : '';
        setPendingTrackingSave(null);

        // Prove the save is visible where the user will look for it: re-read the Tracking list
        // and confirm this session is in it. "Saved" alone has been wrong before.
        const verification = await verifyTrackingBatchVisible(
          typeof savedBatchId === 'string' ? savedBatchId : null
        );
        const shortId =
          typeof savedBatchId === 'string' && savedBatchId ? savedBatchId.slice(0, 8) : '?';
        if (verification.ok) {
          setTrackingSaveStatus(
            `${prefix}Saved ${total} tracking number(s) to Tracking${detail}. Verified: the Tracking page now lists this session with ${verification.count} number(s) (session ${shortId}).`
          );
          showToast(`${prefix}Saved ${total} tracking number(s) to Tracking.`);
        } else {
          setTrackingTxtError(
            `${prefix}The server reported ${total} tracking number(s) saved (session ${shortId}), but the Tracking page list does not show that session: ${verification.reason} Open Tracking and press "Reload list"; if it is still missing, send this message to support.`
          );
          setTrackingSaveStatus(null);
          showToast(`${prefix}Saved, but Tracking does not list the session yet.`);
        }
        setTrackingSaving(false);
        return true;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return fail(
          /failed to fetch|network/i.test(message)
            ? 'Could not reach the server (network error or the site is unreachable).'
            : message
        );
      }
    },
    [showToast]
  );

  /**
   * Step 3: parse the tracking file and ALWAYS save the numbers to Tracking. The recipient-name
   * mapping CSV is a bonus that needs the Step 1 rows from this browser session; when they are
   * missing (page reloaded, came back later) or the counts differ, the CSV is skipped with a
   * clear note — the numbers are still saved, never silently dropped.
   */
  const handleTrackingTxt = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    setTrackingTxtError(null);
    setTrackingSaveStatus(null);
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      const text = String(reader.result);
      const parsed = parseTrackingFile(text, file.name);
      const trackingNumbers = parsed.entries.map((e) => e.trackingNumber);
      if (!trackingNumbers.length) {
        setTrackingTxtError(
          `No tracking numbers found in "${file.name}". Expected one tracking number per line, "Name : tracking" lines, or a CSV with a tracking column.`
        );
        return;
      }
      const dupNote = parsed.duplicatesRemoved
        ? ` ${parsed.duplicatesRemoved} duplicate(s) in the file were ignored.`
        : '';

      const haveCsvRows = !!csvRows?.length;
      const countsMatch = haveCsvRows && trackingNumbers.length === csvRows!.length;

      // Names supplied inside the file (CSV column or "Name : tracking") beat positional matching,
      // which is only trustworthy when the file lines up 1:1 with this session's CSV rows.
      const recipientNames = trackingNumbers.map((_, i) =>
        (parsed.entries[i].recipientName || (countsMatch ? csvRows![i]?.toName : '') || '').trim()
      );

      let prefix: string;
      if (countsMatch) {
        const rowsWithNames = csvRows!.map((row, i) => ({ ...row, toName: recipientNames[i] }));
        const csv = buildTrackingNumbersCsv(rowsWithNames, trackingNumbers);
        const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `sortcerer-tracking-${new Date().toISOString().slice(0, 10)}.csv`;
        a.click();
        URL.revokeObjectURL(url);
        prefix = `Tracking CSV downloaded.${dupNote} `;
      } else if (haveCsvRows) {
        prefix = `Tracking file has ${trackingNumbers.length} tracking number(s) but this session's CSV has ${csvRows!.length} row(s), so the name-mapping CSV was NOT generated (upload a file with one tracking number per CSV row, same order, to get it).${dupNote} `;
      } else {
        prefix = `Step 1 was not run in this browser session, so the name-mapping CSV was skipped (names come from the file only).${dupNote} `;
      }

      const persistRows = trackingNumbers.map((tn, i) => ({
        tracking_number: tn,
        recipient_name: recipientNames[i] || null,
      }));
      const batchLabel = convertSummary
        ? `${convertSummary.orders} order(s) · ${convertSummary.boxes} label(s)`
        : `${trackingNumbers.length} label(s) · ${file.name}`.slice(0, 200);
      await saveTrackingRows(persistRows, batchLabel, prefix);
    };
    reader.onerror = () => {
      setTrackingTxtError('Could not read the uploaded file. Please try again.');
    };
    reader.readAsText(file, 'UTF-8');
  };

  const retryTrackingSave = () => {
    if (!pendingTrackingSave || trackingSaving) return;
    void saveTrackingRows(pendingTrackingSave.rows, pendingTrackingSave.label);
  };

  return (
    <div className="order-hub-container">
      <h1 className="order-hub-title">Order Hub</h1>
      {loadingRef && <p className="order-hub-meta">Loading master reference…</p>}
      {apiError && <div className="order-hub-error">{apiError}</div>}
      {toast && (
        <div className="order-hub-toast" role="alert">
          {toast}
        </div>
      )}

      <section className="order-hub-section order-hub-min-orders-section">
        <h3>Minimum orders per product</h3>
        <p className="order-hub-min-orders-desc">
          Only include products with at least this many order lines. 0 = include all.
        </p>
        <div className="order-hub-form-row order-hub-min-orders-row">
          <label>
            <span className="order-hub-min-orders-label">Minimum order lines:</span>
            <input
              type="number"
              min={0}
              value={minOrdersFilter}
              onChange={(e) => setMinOrdersFilter(Math.max(0, parseInt(e.target.value, 10) || 0))}
              className="order-hub-min-orders-input"
            />
          </label>
        </div>
      </section>

      <section className="order-hub-section">
        <h3>Default From Address</h3>
        <div className="order-hub-form-row">
          <label>
            From Name
            <input
              value={fromAddress.fromName}
              onChange={(e) => setFromAddress((p) => ({ ...p, fromName: e.target.value }))}
            />
          </label>
        </div>
        <div className="order-hub-form-row">
          <label>
            Street 1
            <input
              value={fromAddress.fromStreet1}
              onChange={(e) => setFromAddress((p) => ({ ...p, fromStreet1: e.target.value }))}
            />
          </label>
          <label>
            Street 2
            <input
              value={fromAddress.fromStreet2}
              onChange={(e) => setFromAddress((p) => ({ ...p, fromStreet2: e.target.value }))}
            />
          </label>
        </div>
        <div className="order-hub-form-row">
          <label>
            City
            <input
              value={fromAddress.fromCity}
              onChange={(e) => setFromAddress((p) => ({ ...p, fromCity: e.target.value }))}
            />
          </label>
          <label>
            State
            <input
              value={fromAddress.fromState}
              onChange={(e) => setFromAddress((p) => ({ ...p, fromState: e.target.value.trim() }))}
            />
          </label>
          <label>
            ZIP
            <input
              value={fromAddress.fromZip}
              onChange={(e) =>
                setFromAddress((p) => ({ ...p, fromZip: normalizeZip(e.target.value) }))
              }
              maxLength={5}
            />
          </label>
        </div>
        <button type="button" className="order-hub-btn order-hub-btn-primary" onClick={saveFromAddress}>
          Save From Address
        </button>
        {fromSaved && <span className="order-hub-success"> Saved.</span>}
      </section>

      <section className="order-hub-section">
        <div className="order-hub-step1-header">
          <h3>Step 1: Upload Unshipped Orders (.txt)</h3>
          <label className="order-hub-file-order-row">
            <span className="order-hub-switch">
              <input
                type="checkbox"
                checked={fileOrderOnly}
                onChange={(e) => {
                  setFileOrderOnly(e.target.checked);
                  setCsvRows(null);
                  setConvertSummary(null);
                  setBulkConfirmOrderIds(null);
                  trackingBatchIdRef.current = null;
                  setPdfError(null);
                  setCombineZipError(null);
                  setTrackingTxtError(null);
                  setTrackingSaveStatus(null);
                  setPendingTrackingSave(null);
                }}
                aria-label="File order only: no product sort, no labels PDF"
              />
              <span className="order-hub-switch-slider" aria-hidden="true" />
            </span>
            <span>File order only (no sort / no labels PDF)</span>
          </label>
        </div>
        <p className="order-hub-min-orders-desc">
          Master reference is managed in Settings. Missing weight/max qty auto-fills via the API when an
          ASIN is known.
        </p>
        <input
          ref={unshippedFileRef}
          type="file"
          accept=".txt,text/plain"
          onChange={handleUnshippedFile}
          style={{ display: 'none' }}
        />
        <div
          className="order-hub-upload-area"
          onClick={() => unshippedFileRef.current?.click()}
          onKeyDown={(e) => e.key === 'Enter' && unshippedFileRef.current?.click()}
          role="button"
          tabIndex={0}
        >
          Click to upload Amazon unshipped orders .txt
        </div>
        {parseError && <div className="order-hub-error">{parseError}</div>}
        {convertSummary && (
          <div className="order-hub-summary">
            Converted {convertSummary.orders} order lines → {convertSummary.boxes} box rows
            {convertSummary.unknownResolved > 0 &&
              ` · ${convertSummary.unknownResolved} SKU(s) resolved`}
            {convertSummary.ordersFilteredOut
              ? ` · ${convertSummary.ordersFilteredOut} filtered out`
              : ''}
            <div className="order-hub-csv-download-row">
              <label className="order-hub-csv-template">
                CSV template
                <select
                  value={csvTemplate}
                  onChange={(e) => setCsvTemplate(e.target.value as CsvTemplate)}
                  aria-label="CSV template"
                >
                  {CSV_TEMPLATE_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>
              <button type="button" className="order-hub-btn order-hub-btn-primary" onClick={downloadCsv}>
                Download CSV
              </button>
            </div>
            {bulkConfirmOrderIds && bulkConfirmOrderIds.length > 0 && (
              <div className="order-hub-bulk-confirm">
                <p>
                  {bulkConfirmOrderIds.length} order(s) — bulk confirm shipment links in groups of{' '}
                  {BULK_CONFIRM_CHUNK_SIZE}:
                </p>
                <ul className="order-hub-bulk-confirm-links">
                  {Array.from(
                    { length: Math.ceil(bulkConfirmOrderIds.length / BULK_CONFIRM_CHUNK_SIZE) },
                    (_, i) => {
                      const chunk = bulkConfirmOrderIds.slice(
                        i * BULK_CONFIRM_CHUNK_SIZE,
                        (i + 1) * BULK_CONFIRM_CHUNK_SIZE
                      );
                      const href = `${BULK_CONFIRM_BASE}/${chunk.join(';')}`;
                      return (
                        <li key={i}>
                          <a
                            className="order-hub-bulk-confirm-link"
                            href={href}
                            target="_blank"
                            rel="noreferrer"
                          >
                            Link {i + 1}: orders {i * BULK_CONFIRM_CHUNK_SIZE + 1}–
                            {i * BULK_CONFIRM_CHUNK_SIZE + chunk.length}
                          </a>
                        </li>
                      );
                    }
                  )}
                </ul>
              </div>
            )}
          </div>
        )}
      </section>

      {!fileOrderOnly && (
        <section className="order-hub-section">
          <div className="order-hub-step1-header">
            <h3>Step 2: Labels PDF</h3>
            <label className="order-hub-file-order-row">
              <span className="order-hub-switch">
                <input
                  type="checkbox"
                  checked={combineIntoOnePdf}
                  onChange={(e) => {
                    setCombineIntoOnePdf(e.target.checked);
                    setPdfError(null);
                  }}
                  aria-label="Download as one combined PDF"
                />
                <span className="order-hub-switch-slider" aria-hidden="true" />
              </span>
              <span>Combine into one PDF</span>
            </label>
          </div>
          <p className="order-hub-min-orders-desc">
            Upload a single PDF with one label per CSV row, in the same order as the CSV.
          </p>
          <input
            ref={labelsPdfRef}
            type="file"
            accept="application/pdf"
            onChange={handleLabelsPdf}
            disabled={!csvRows?.length || pdfProcessing}
            style={{ display: 'none' }}
          />
          <div
            className="order-hub-upload-area"
            onClick={() => csvRows?.length && !pdfProcessing && labelsPdfRef.current?.click()}
            onKeyDown={(e) => {
              if (csvRows?.length && !pdfProcessing && e.key === 'Enter') {
                labelsPdfRef.current?.click();
              }
            }}
            role="button"
            tabIndex={csvRows?.length && !pdfProcessing ? 0 : -1}
            aria-disabled={!csvRows?.length || pdfProcessing}
            style={{
              opacity: csvRows?.length && !pdfProcessing ? 1 : 0.6,
              cursor: csvRows?.length && !pdfProcessing ? 'pointer' : 'not-allowed',
            }}
          >
            {pdfProcessing
              ? 'Processing…'
              : combineIntoOnePdf
                ? 'Choose Labels PDF (combined download)'
                : 'Choose Labels PDF (ZIP download)'}
          </div>
          {pdfError && <div className="order-hub-error">{pdfError}</div>}
          <details className="order-hub-combine-zip">
            <summary className="order-hub-combine-zip-title">Optional: combine an existing labels ZIP</summary>
            <p className="order-hub-min-orders-desc">
              Merge its PDF files alphabetically into one PDF. Non-PDFs such as
              multi-unit-report.txt are skipped.
            </p>
            <input
              ref={labelsZipRef}
              type="file"
              accept=".zip"
              onChange={handleCombineLabelsZip}
              disabled={combineZipProcessing}
              style={{ display: 'none' }}
            />
            <button
              type="button"
              className="order-hub-btn"
              disabled={combineZipProcessing}
              onClick={() => labelsZipRef.current?.click()}
            >
              {combineZipProcessing ? 'Combining…' : 'Combine ZIP PDFs'}
            </button>
            {combineZipError && <div className="order-hub-error">{combineZipError}</div>}
          </details>
        </section>
      )}

      <section className="order-hub-section">
        <h3>Step {fileOrderOnly ? '2' : '3'}: Tracking numbers</h3>
        <p className="order-hub-min-orders-desc">
          Upload a tracking txt/csv: a .txt with one tracking number per line, or a .csv with
          recipient name and tracking number columns (the downloaded &quot;Tracking Numbers&quot;
          file works too), in the same order as the CSV rows
          {fileOrderOnly ? '.' : ' and label PDF pages.'} All tracking numbers are saved in{' '}
          <a href="/tracking" style={{ color: 'var(--sc-accent)' }}>
            Tracking
          </a>
          {!csvRows?.length && (
            <>
              {' '}
              <em>
                (Step 1 has not been run in this session, so the recipient-name CSV will be skipped
                — the numbers are still saved.)
              </em>
            </>
          )}
        </p>
        <input
          ref={trackingTxtRef}
          type="file"
          accept=".txt,.csv,text/plain,text/csv"
          onChange={handleTrackingTxt}
          disabled={trackingSaving}
          style={{ display: 'none' }}
        />
        <div
          className="order-hub-upload-area"
          onClick={() => !trackingSaving && trackingTxtRef.current?.click()}
          onKeyDown={(e) => {
            if (!trackingSaving && e.key === 'Enter') trackingTxtRef.current?.click();
          }}
          role="button"
          tabIndex={trackingSaving ? -1 : 0}
          aria-disabled={trackingSaving}
          style={{
            opacity: trackingSaving ? 0.6 : 1,
            cursor: trackingSaving ? 'progress' : 'pointer',
          }}
        >
          {trackingSaving ? 'Saving…' : 'Upload tracking txt/csv'}
        </div>
        {trackingTxtError && (
          <div className="order-hub-error" role="alert">
            {trackingTxtError}
          </div>
        )}
        {trackingSaveStatus && (
          <div className="order-hub-success order-hub-tracking-status" role="status">
            {trackingSaveStatus}
          </div>
        )}
        {pendingTrackingSave && !trackingSaving && (
          <button
            type="button"
            className="order-hub-btn order-hub-btn-primary"
            onClick={retryTrackingSave}
            style={{ marginTop: '0.5rem' }}
          >
            Retry save ({pendingTrackingSave.rows.length} tracking number(s))
          </button>
        )}
      </section>

      {highQtyConfirmModal && (
        <div className="order-hub-modal-overlay">
          <div className="order-hub-modal order-hub-modal-wide">
            <h4>High quantity orders</h4>
            <p className="order-hub-min-orders-desc">
              These orders have more than 4 units. Include them in the CSV, or omit them and
              convert the rest.
            </p>
            <ul className="order-hub-high-qty-list">
              {highQtyConfirmModal.map((o, i) => (
                <li key={i}>
                  {o.sku} — {o.productName} (qty {o.qty})
                </li>
              ))}
            </ul>
            <div className="form-actions">
              <button
                type="button"
                className="order-hub-btn"
                onClick={() => {
                  setHighQtyConfirmModal(null);
                  pendingConversionOrderRowsRef.current = null;
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                className="order-hub-btn"
                onClick={() => {
                  const rows = pendingConversionOrderRowsRef.current;
                  setHighQtyConfirmModal(null);
                  pendingConversionOrderRowsRef.current = null;
                  if (!rows) return;
                  const withoutHighQty = rows.filter((o) => o.qty <= 4);
                  if (withoutHighQty.length === 0) {
                    showToast('No orders left after omitting. Upload a new file to try again.');
                    return;
                  }
                  pendingConversionOmittedRef.current += rows.length - withoutHighQty.length;
                  runConversion(withoutHighQty);
                }}
              >
                Omit these orders
              </button>
              <button
                type="button"
                className="order-hub-btn order-hub-btn-primary"
                onClick={() => {
                  const rows = pendingConversionOrderRowsRef.current;
                  setHighQtyConfirmModal(null);
                  pendingConversionOrderRowsRef.current = null;
                  if (rows) runConversion(rows);
                }}
              >
                Include &amp; continue
              </button>
            </div>
          </div>
        </div>
      )}

      {missingSkuModal && (
        <MissingSkuModal
          key={missingSkuModal.sku}
          modal={missingSkuModal}
          onCancel={() => setMissingSkuModal(null)}
        />
      )}
    </div>
  );
}

function MissingSkuModal({
  modal,
  onCancel,
}: {
  modal: {
    sku: string;
    productName: string;
    asin?: string;
    resolve: (ref: MasterRefEntry) => Promise<void>;
    keepaMsg?: string;
  };
  onCancel: () => void;
}) {
  const [weight, setWeight] = useState('1');
  const [maxQty, setMaxQty] = useState('1');
  const [name, setName] = useState(modal.productName);
  const [asin, setAsin] = useState(modal.asin || '');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const save = async () => {
    setSaving(true);
    setSaveError(null);
    const w = Math.max(1, Math.ceil(parseFloat(weight) || 1));
    const m = Math.max(1, parseInt(maxQty, 10) || 1);
    try {
      await modal.resolve({
        sku: modal.sku,
        asin: asin || undefined,
        weight: w,
        maxQtyPerBox: capMaxQtyByWeight(m, w),
        productName: name,
      });
    } catch (err: unknown) {
      setSaveError(err instanceof Error ? err.message : 'Failed to save master reference');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="order-hub-modal-overlay">
      <div className="order-hub-modal">
        <h4>Missing master data: {modal.sku}</h4>
        {modal.keepaMsg && <p className="order-hub-min-orders-desc">{modal.keepaMsg}</p>}
        {saveError && <div className="order-hub-error">{saveError}</div>}
        <label>ASIN (optional)</label>
        <input value={asin} onChange={(e) => setAsin(e.target.value.trim().toUpperCase())} />
        <label>Single-unit weight (lbs)</label>
        <input type="number" min={1} value={weight} onChange={(e) => setWeight(e.target.value)} />
        <label>Max units per box</label>
        <input type="number" min={1} value={maxQty} onChange={(e) => setMaxQty(e.target.value)} />
        <label>Product name</label>
        <input value={name} onChange={(e) => setName(e.target.value)} />
        <div className="form-actions">
          <button type="button" className="order-hub-btn" onClick={onCancel} disabled={saving}>
            Cancel
          </button>
          <button
            type="button"
            className="order-hub-btn order-hub-btn-primary"
            disabled={saving}
            onClick={() => void save()}
          >
            {saving ? 'Saving…' : 'Save & continue'}
          </button>
        </div>
      </div>
    </div>
  );
}
