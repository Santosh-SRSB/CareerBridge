import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { createHash } from 'crypto';
import { ALLOWED_UPLOAD_EXTENSIONS, CAMPAIGN_FILE_LIMITS } from './campaign.constants';
import { cellToText } from './campaign-phone.util';

export type CampaignFileKind = 'xlsx' | 'xls' | 'csv';

export class CampaignFileError extends Error {
  constructor(
    readonly code:
      | 'EMPTY_FILE'
      | 'FILE_TOO_LARGE'
      | 'UNSUPPORTED_TYPE'
      | 'TYPE_MISMATCH'
      | 'CORRUPT_FILE'
      | 'NO_DATA'
      | 'TOO_MANY_ROWS'
      | 'TOO_MANY_COLUMNS'
      | 'NO_HEADER',
    message: string,
  ) {
    super(message);
    this.name = 'CampaignFileError';
  }
}

export type ParsedCampaignFile = {
  kind: CampaignFileKind;
  sheetName: string | null;
  headers: string[];
  /** Non-empty data rows. `rowNumber` is the 1-based row in the source sheet (header = first non-empty row). */
  rows: Array<{ rowNumber: number; values: string[] }>;
  emptyRows: number;
  sha256: string;
};

export type FileLimits = {
  maxBytes: number;
  maxRows: number;
  maxColumns: number;
  maxCellLength: number;
  /** What an .xlsx may expand to. Parsing cost is roughly 15x this in memory, so it is sized for a 1 GiB container. */
  maxUncompressedBytes?: number;
};

export function fileLimitsFromEnv(env: Record<string, string | undefined> = process.env): FileLimits {
  const num = (value: string | undefined, fallback: number) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
  };
  return {
    maxBytes: num(env.WHATSAPP_CAMPAIGN_MAX_FILE_BYTES, CAMPAIGN_FILE_LIMITS.maxBytes),
    maxRows: num(env.WHATSAPP_CAMPAIGN_MAX_ROWS, CAMPAIGN_FILE_LIMITS.maxRows),
    maxColumns: CAMPAIGN_FILE_LIMITS.maxColumns,
    maxCellLength: CAMPAIGN_FILE_LIMITS.maxCellLength,
    maxUncompressedBytes: num(env.WHATSAPP_CAMPAIGN_MAX_UNCOMPRESSED_BYTES, MAX_UNCOMPRESSED_BYTES),
  };
}

const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04];
const OLE_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
/**
 * Default cap on what an .xlsx may expand to (zip-bomb guard). Measured: formatting-only rows cost about 25 MB of RSS per
 * MB of sheet XML (20 MB -> ~500 MB, 50 MB -> ~1.1 GB, 100 MB -> ~1.6 GB and 10 s), and the API container has 1 GiB.
 * 24 MiB comfortably holds 25,000 real rows and keeps the worst case near 600 MB.
 */
export const MAX_UNCOMPRESSED_BYTES = 24 * 1024 * 1024;

function startsWith(buffer: Buffer, magic: number[]) {
  return buffer.length >= magic.length && magic.every((byte, i) => buffer[i] === byte);
}

export function extensionOf(fileName: string): string {
  const match = /\.[^./\\]+$/.exec(fileName.trim().toLowerCase());
  return match ? match[0] : '';
}

/**
 * Decides the real format from the bytes, then requires the extension to agree with it.
 * A renamed executable, an HTML page or a macro workbook is rejected before any parser sees it.
 */
export function detectFileKind(fileName: string, buffer: Buffer): CampaignFileKind {
  const ext = extensionOf(fileName);
  if (!(ALLOWED_UPLOAD_EXTENSIONS as readonly string[]).includes(ext)) {
    throw new CampaignFileError('UNSUPPORTED_TYPE', 'Unsupported file type. Upload an .xlsx, .xls or .csv file.');
  }
  const sniffed: CampaignFileKind | null = startsWith(buffer, ZIP_MAGIC)
    ? 'xlsx'
    : startsWith(buffer, OLE_MAGIC)
      ? 'xls'
      : null;
  if (ext === '.csv') {
    if (sniffed) {
      throw new CampaignFileError('TYPE_MISMATCH', 'This file is a spreadsheet saved with a .csv extension. Re-save it as CSV or upload it as .xlsx.');
    }
    // Plain text only: NUL bytes mean binary (UTF-16 is handled by its BOM below).
    const isUtf16 = (buffer[0] === 0xff && buffer[1] === 0xfe) || (buffer[0] === 0xfe && buffer[1] === 0xff);
    if (!isUtf16 && buffer.subarray(0, Math.min(buffer.length, 8192)).includes(0)) {
      throw new CampaignFileError('CORRUPT_FILE', 'The CSV file contains binary data and cannot be read.');
    }
    return 'csv';
  }
  const expected: CampaignFileKind = ext === '.xlsx' ? 'xlsx' : 'xls';
  if (!sniffed) {
    throw new CampaignFileError('CORRUPT_FILE', `The file is not a valid ${expected.toUpperCase()} workbook or is corrupted.`);
  }
  if (sniffed !== expected) {
    throw new CampaignFileError(
      'TYPE_MISMATCH',
      `The file extension (.${expected}) does not match its content (${sniffed.toUpperCase()}). Re-save the file in the correct format.`,
    );
  }
  return sniffed;
}

/** Header names: trimmed, blank ones named "Column N", duplicates suffixed so mappings stay unambiguous. */
export function normalizeHeaders(raw: string[]): string[] {
  const seen = new Map<string, number>();
  return raw.map((header, index) => {
    const base = header.trim() || `Column ${index + 1}`;
    const key = base.toLowerCase();
    const count = (seen.get(key) ?? 0) + 1;
    seen.set(key, count);
    return count === 1 ? base : `${base} (${count})`;
  });
}

function isBlankRow(values: string[]) {
  return values.every((value) => value === '');
}

function trimTrailingEmpty(values: string[]) {
  let end = values.length;
  while (end > 0 && values[end - 1] === '') end -= 1;
  return values.slice(0, end);
}

function clampCell(value: string, limits: FileLimits) {
  return value.length > limits.maxCellLength ? value.slice(0, limits.maxCellLength) : value;
}

/** RFC 4180 parser with delimiter detection (comma, semicolon, tab). */
export function parseCsvText(text: string): string[][] {
  const clean = text.replace(/^\uFEFF/, '');
  const firstLine = clean.split(/\r?\n/, 1)[0] ?? '';
  const delimiter = [',', ';', '\t'].reduce(
    (best, d) => (firstLine.split(d).length > firstLine.split(best).length ? d : best),
    ',',
  );
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i]!;
    if (quoted) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i += 1;
        } else quoted = false;
      } else field += ch;
    } else if (ch === '"' && field === '') {
      quoted = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && clean[i + 1] === '\n') i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else field += ch;
  }
  if (quoted) throw new CampaignFileError('CORRUPT_FILE', 'The CSV file has an unterminated quoted value.');
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function decodeCsv(buffer: Buffer): string {
  if (buffer[0] === 0xff && buffer[1] === 0xfe) return buffer.subarray(2).toString('utf16le');
  if (buffer[0] === 0xfe && buffer[1] === 0xff) {
    const swapped = Buffer.from(buffer.subarray(2));
    swapped.swap16();
    return swapped.toString('utf16le');
  }
  return buffer.toString('utf8');
}

function buildResult(
  kind: CampaignFileKind,
  sheetName: string | null,
  grid: Array<{ rowNumber: number; values: string[] }>,
  sha256: string,
  limits: FileLimits,
): ParsedCampaignFile {
  const headerIndex = grid.findIndex((row) => !isBlankRow(row.values));
  if (headerIndex < 0) throw new CampaignFileError('NO_DATA', 'The file has no data.');
  const headerRow = trimTrailingEmpty(grid[headerIndex]!.values);
  if (headerRow.length > limits.maxColumns) {
    throw new CampaignFileError('TOO_MANY_COLUMNS', `The file has more than ${limits.maxColumns} columns.`);
  }
  const headers = normalizeHeaders(headerRow);
  if (!headers.length) throw new CampaignFileError('NO_HEADER', 'The first row must contain column headers.');
  const rows: ParsedCampaignFile['rows'] = [];
  let emptyRows = 0;
  for (const row of grid.slice(headerIndex + 1)) {
    const values = headers.map((_, i) => clampCell(row.values[i] ?? '', limits));
    if (isBlankRow(values)) {
      emptyRows += 1;
      continue;
    }
    rows.push({ rowNumber: row.rowNumber, values });
    if (rows.length > limits.maxRows) {
      throw new CampaignFileError('TOO_MANY_ROWS', `The file has more than ${limits.maxRows.toLocaleString('en-US')} data rows. Split it into smaller files.`);
    }
  }
  if (!rows.length) throw new CampaignFileError('NO_DATA', 'The file has headers but no data rows.');
  return { kind, sheetName, headers, rows, emptyRows, sha256 };
}

async function readXlsx(buffer: Buffer, limits: FileLimits) {
  try {
    const zip = await JSZip.loadAsync(buffer);
    let total = 0;
    zip.forEach((_path, entry) => {
      total += (entry as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize ?? 0;
    });
    if (total > (limits.maxUncompressedBytes ?? MAX_UNCOMPRESSED_BYTES)) {
      throw new CampaignFileError(
        'CORRUPT_FILE',
        'The workbook expands to an unreasonable size (often thousands of blank formatted rows) and was rejected. Save the list as a new .xlsx or as .csv and upload again.',
      );
    }
    if (!zip.file('xl/workbook.xml')) {
      throw new CampaignFileError('CORRUPT_FILE', 'The file is not a valid XLSX workbook.');
    }
  } catch (err) {
    if (err instanceof CampaignFileError) throw err;
    throw new CampaignFileError('CORRUPT_FILE', 'The file is not a valid XLSX workbook or is corrupted.');
  }
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(buffer as unknown as ExcelJS.Buffer);
  } catch {
    throw new CampaignFileError('CORRUPT_FILE', 'The XLSX workbook could not be read. It may be corrupted or password protected.');
  }
  const sheet = workbook.worksheets.find((ws) => ws.state !== 'hidden' && ws.actualRowCount > 0);
  if (!sheet) throw new CampaignFileError('NO_DATA', 'The workbook has no sheet with data.');
  const columnCount = Math.min(sheet.actualColumnCount || sheet.columnCount, limits.maxColumns + 1);
  const grid: Array<{ rowNumber: number; values: string[] }> = [];
  let seen = 0;
  sheet.eachRow({ includeEmpty: true }, (row, rowNumber) => {
    seen += 1;
    // Cap sheets padded with formatting-only rows.
    if (seen > limits.maxRows * 4 + 10) return;
    const values: string[] = [];
    for (let c = 1; c <= columnCount; c += 1) values.push(cellToText(row.getCell(c).value));
    grid.push({ rowNumber, values });
  });
  return { sheetName: sheet.name, grid };
}

async function readXls(buffer: Buffer, limits: FileLimits) {
  let XLSX: typeof import('xlsx');
  try {
    XLSX = await import('xlsx');
  } catch {
    throw new CampaignFileError('UNSUPPORTED_TYPE', 'Legacy .xls files are not supported on this server. Save the file as .xlsx or .csv.');
  }
  try {
    const wb = XLSX.read(buffer, {
      type: 'buffer',
      cellDates: true,
      cellFormula: false,
      cellHTML: false,
      bookVBA: false,
      cellStyles: false,
      sheetStubs: false,
    });
    const name = wb.SheetNames.find((n) => {
      const ws = wb.Sheets[n];
      return ws && ws['!ref'];
    });
    if (!name) throw new CampaignFileError('NO_DATA', 'The workbook has no sheet with data.');
    const sheet = wb.Sheets[name]!;
    // A sheet can declare a huge used range (up to 1M rows x 16K columns); never let sheet_to_json walk it.
    // Shrink the range to where cells really exist (only real cells are keys of the sheet object).
    const range = XLSX.utils.decode_range(sheet['!ref'] as string);
    let lastRow = 0;
    let lastCol = 0;
    for (const key of Object.keys(sheet)) {
      if (key.charCodeAt(0) === 33 /* '!' */) continue;
      const cell = XLSX.utils.decode_cell(key);
      if (cell.r > lastRow) lastRow = cell.r;
      if (cell.c > lastCol) lastCol = cell.c;
    }
    range.e.r = Math.min(range.e.r, lastRow, limits.maxRows * 4 + 10);
    range.e.c = Math.min(range.e.c, lastCol, limits.maxColumns + 1);
    sheet['!ref'] = XLSX.utils.encode_range(range);
    const matrix = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, raw: true, defval: '', blankrows: true });
    return {
      sheetName: name,
      grid: matrix.map((row, i) => ({ rowNumber: i + 1, values: (row as unknown[]).map((v) => cellToText(v)) })),
    };
  } catch (err) {
    if (err instanceof CampaignFileError) throw err;
    throw new CampaignFileError('CORRUPT_FILE', 'The XLS workbook could not be read. It may be corrupted or password protected.');
  }
}

/**
 * Validates and parses an uploaded list entirely in memory (no temp files are written, so nothing needs cleanup).
 */
export async function parseCampaignFile(
  fileName: string,
  buffer: Buffer,
  limits: FileLimits = fileLimitsFromEnv(),
): Promise<ParsedCampaignFile> {
  if (!buffer || buffer.length === 0) throw new CampaignFileError('EMPTY_FILE', 'The uploaded file is empty.');
  if (buffer.length > limits.maxBytes) {
    throw new CampaignFileError('FILE_TOO_LARGE', `The file is larger than ${Math.round(limits.maxBytes / 1024 / 1024)} MB.`);
  }
  const kind = detectFileKind(fileName, buffer);
  const sha256 = createHash('sha256').update(buffer).digest('hex');
  if (kind === 'csv') {
    const rows = parseCsvText(decodeCsv(buffer));
    const grid = rows.map((values, i) => ({ rowNumber: i + 1, values: values.map((v) => v.trim()) }));
    return buildResult('csv', null, grid, sha256, limits);
  }
  const { sheetName, grid } = kind === 'xlsx' ? await readXlsx(buffer, limits) : await readXls(buffer, limits);
  return buildResult(kind, sheetName, grid, sha256, limits);
}

const PHONE_HEADERS = ['phone', 'phone number', 'phonenumber', 'mobile', 'mobile number', 'mobile no', 'mobile no.', 'whatsapp', 'whatsapp number', 'whatsapp no', 'contact', 'contact number', 'contact no', 'cell', 'telephone', 'tel'];
const NAME_HEADERS = ['candidate name', 'name', 'full name', 'fullname', 'candidate', 'first name', 'firstname', 'student name'];
const EMAIL_HEADERS = ['email', 'email address', 'e-mail', 'mail', 'email id'];

function findHeader(headers: string[], candidates: string[]) {
  const lowered = headers.map((h) => h.toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim());
  for (const candidate of candidates) {
    const index = lowered.indexOf(candidate);
    if (index >= 0) return headers[index]!;
  }
  for (const candidate of candidates) {
    const index = lowered.findIndex((h) => h.includes(candidate));
    if (index >= 0) return headers[index]!;
  }
  return null;
}

/** Best-effort column suggestion shown pre-selected in the mapping step; the admin can change it. */
export function suggestColumnMapping(headers: string[]) {
  return {
    phoneColumn: findHeader(headers, PHONE_HEADERS),
    nameColumn: findHeader(headers, NAME_HEADERS),
    emailColumn: findHeader(headers, EMAIL_HEADERS),
  };
}
