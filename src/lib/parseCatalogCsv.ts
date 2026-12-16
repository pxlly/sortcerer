/**
 * Parse an Amazon Seller Central "Manage All Inventory" download (CSV/TSV) into
 * SKU / ASIN / title rows for the master reference.
 *
 * Seller Central exports vary: the newer download is a quoted, comma-separated file
 * with a UTF-8 BOM and headers like `SKU, ASIN, Product Title, Status, …`; the older
 * "All Listings Report" is tab-separated with `seller-sku, asin1, item-name, status`.
 * The delimiter and column positions are detected from the header row, so either
 * layout (and a semicolon-delimited spreadsheet export) parses the same way.
 *
 * Weight / max-per-box are deliberately not read: the export has no usable package
 * weight, so those stay null for API Enrich to fill in.
 */

export type CatalogCsvDelimiter = 'comma' | 'tab' | 'semicolon';

export interface CatalogCsvRow {
  sku: string;
  /** Upper-cased and validated (10 alphanumerics); null when missing or malformed. */
  asin: string | null;
  product_name: string | null;
  /** Raw listing status from the file (e.g. "Active", "Inactive"); null without a status column. */
  status: string | null;
}

export interface CatalogCsvDetectedColumns {
  delimiter: CatalogCsvDelimiter;
  /** Original header text of each matched column; null when no alias matched. */
  sku: string | null;
  asin: string | null;
  title: string | null;
  status: string | null;
  /** Every header in the file, as written (BOM stripped), for error messages. */
  headers: string[];
}

export interface CatalogCsvParseResult {
  rows: CatalogCsvRow[];
  /** Non-empty data rows dropped because they had no SKU. */
  skipped: number;
  detectedColumns: CatalogCsvDetectedColumns;
  /** Listing-status breakdown of the kept rows (empty when there is no status column). */
  statusCounts: Record<string, number>;
}

const BOM = '\uFEFF';
const ASIN_RE = /^[A-Z0-9]{10}$/;

const DELIMITERS: Record<CatalogCsvDelimiter, string> = {
  comma: ',',
  tab: '\t',
  semicolon: ';',
};

/** Header aliases, compared after normalizeHeader(). Earlier entries win when several match. */
const SKU_ALIASES = ['sku', 'seller sku', 'merchant sku', 'msku', 'item sku', 'your sku', 'seller sku id'];
const ASIN_ALIASES = ['asin', 'asin1', 'asin 1', 'asin1 id'];
const TITLE_ALIASES = [
  'product title',
  'item name',
  'title',
  'product name',
  'item title',
  'listing title',
  'name',
  'item description',
  'description',
];
const STATUS_ALIASES = ['status', 'listing status', 'item status', 'listing state'];

/** Lower-case, trim, and treat `-`, `_` and runs of whitespace as a single space. */
function normalizeHeader(header: string): string {
  return header
    .replace(BOM, '')
    .trim()
    .toLowerCase()
    .replace(/["']/g, '')
    .replace(/[-_\s]+/g, ' ')
    .trim();
}

/** Count delimiter characters outside quotes in one line. */
function countOutsideQuotes(line: string, delimiter: string): number {
  let count = 0;
  let inQuotes = false;
  for (const c of line) {
    if (c === '"') inQuotes = !inQuotes;
    else if (!inQuotes && c === delimiter) count++;
  }
  return count;
}

export function detectDelimiter(text: string): CatalogCsvDelimiter {
  const firstLine = text.split(/\r?\n/).find((l) => l.trim().length > 0) ?? '';
  let best: CatalogCsvDelimiter = 'comma';
  let bestCount = -1;
  // Tab first: a tab-separated title may legitimately contain commas, never the reverse.
  for (const name of ['tab', 'comma', 'semicolon'] as const) {
    const count = countOutsideQuotes(firstLine, DELIMITERS[name]);
    if (count > bestCount) {
      best = name;
      bestCount = count;
    }
  }
  return best;
}

/**
 * Minimal RFC 4180 reader: quoted fields may contain the delimiter, doubled quotes
 * and line breaks; records end at \n, \r\n or a lone \r. Cells are not trimmed here.
 */
export function parseDelimited(text: string, delimiter: string): string[][] {
  const records: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;
  let cellStarted = false;

  const endCell = () => {
    row.push(cell);
    cell = '';
    cellStarted = false;
  };
  const endRow = () => {
    endCell();
    records.push(row);
    row = [];
  };

  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += c;
      }
      continue;
    }
    if (c === '"' && !cellStarted) {
      inQuotes = true;
      cellStarted = true;
    } else if (c === delimiter) {
      endCell();
    } else if (c === '\n') {
      endRow();
    } else if (c === '\r') {
      if (text[i + 1] === '\n') i++;
      endRow();
    } else {
      cell += c;
      cellStarted = true;
    }
  }
  // Flush a final record that has no trailing newline.
  if (cellStarted || cell.length > 0 || row.length > 0) endRow();

  return records;
}

function findColumn(headers: string[], aliases: string[]): number {
  const normalized = headers.map(normalizeHeader);
  for (const alias of aliases) {
    const idx = normalized.indexOf(alias);
    if (idx !== -1) return idx;
  }
  return -1;
}

const cleanCell = (cells: string[], idx: number): string =>
  idx >= 0 ? (cells[idx] ?? '').replace(/\s+/g, ' ').trim() : '';

export function parseCatalogCsv(text: string): CatalogCsvParseResult {
  const body = text.startsWith(BOM) ? text.slice(1) : text;
  const delimiter = detectDelimiter(body);
  const records = parseDelimited(body, DELIMITERS[delimiter]).filter((cells) =>
    cells.some((c) => c.trim().length > 0)
  );

  const headerCells = (records[0] ?? []).map((h) => h.replace(BOM, '').trim());
  const skuIdx = findColumn(headerCells, SKU_ALIASES);
  const asinIdx = findColumn(headerCells, ASIN_ALIASES);
  const titleIdx = findColumn(headerCells, TITLE_ALIASES);
  const statusIdx = findColumn(headerCells, STATUS_ALIASES);

  const detectedColumns: CatalogCsvDetectedColumns = {
    delimiter,
    sku: skuIdx >= 0 ? headerCells[skuIdx] : null,
    asin: asinIdx >= 0 ? headerCells[asinIdx] : null,
    title: titleIdx >= 0 ? headerCells[titleIdx] : null,
    status: statusIdx >= 0 ? headerCells[statusIdx] : null,
    headers: headerCells,
  };

  const rows: CatalogCsvRow[] = [];
  const statusCounts: Record<string, number> = {};
  let skipped = 0;

  if (skuIdx === -1) {
    return { rows, skipped, detectedColumns, statusCounts };
  }

  for (let i = 1; i < records.length; i++) {
    const cells = records[i];
    const sku = cleanCell(cells, skuIdx);
    if (!sku) {
      skipped++;
      continue;
    }
    const asinRaw = cleanCell(cells, asinIdx).toUpperCase();
    const status = cleanCell(cells, statusIdx) || null;
    rows.push({
      sku,
      asin: ASIN_RE.test(asinRaw) ? asinRaw : null,
      product_name: cleanCell(cells, titleIdx).slice(0, 500) || null,
      status,
    });
    if (status) statusCounts[status] = (statusCounts[status] ?? 0) + 1;
  }

  return { rows, skipped, detectedColumns, statusCounts };
}
