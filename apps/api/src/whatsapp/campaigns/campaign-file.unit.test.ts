import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import ExcelJS from 'exceljs';
import { CampaignFileError, detectFileKind, fileLimitsFromEnv, parseCampaignFile, parseCsvText, suggestColumnMapping } from './campaign-file.util';

const limits = { maxBytes: 1024 * 1024, maxRows: 50, maxColumns: 20, maxCellLength: 100 };

async function xlsxBuffer(rows: unknown[][], opts: { phoneAsNumber?: boolean } = {}) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Sheet1');
  rows.forEach((r) => ws.addRow(r));
  void opts;
  return Buffer.from(await wb.xlsx.writeBuffer());
}

async function xlsBuffer(rows: unknown[][]) {
  const XLSX: any = await import('xlsx');
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'Sheet1');
  return Buffer.from(XLSX.write(wb, { bookType: 'biff8', type: 'buffer' }));
}

const rejects = (promise: Promise<unknown>, code: string) =>
  assert.rejects(promise, (err: unknown) => err instanceof CampaignFileError && err.code === code);

describe('campaign file parsing', () => {
  it('parses CSV (quotes, semicolons, BOM, blank lines) and counts empty rows', async () => {
    const csv = '\ufeffName;Phone\r\n"Doe, Jane";+91 98765 43210\r\n\r\n;\r\nBob;+1 202 555 0143\r\n';
    const parsed = await parseCampaignFile('people.csv', Buffer.from(csv), limits);
    assert.equal(parsed.kind, 'csv');
    assert.deepEqual(parsed.headers, ['Name', 'Phone']);
    assert.equal(parsed.rows.length, 2);
    assert.deepEqual(parsed.rows[0]!.values, ['Doe, Jane', '+91 98765 43210']);
    assert.ok(parsed.emptyRows >= 1);
    assert.equal(parsed.sha256.length, 64);
  });

  it('parses .xlsx and keeps long numbers intact as text', async () => {
    const parsed = await parseCampaignFile('people.xlsx', await xlsxBuffer([['Name', 'Phone'], ['Asha', 919876543210], ['Bob', '+12025550143']]), limits);
    assert.equal(parsed.kind, 'xlsx');
    assert.deepEqual(parsed.rows.map((r) => r.values[1]), ['919876543210', '+12025550143']);
    assert.equal(parsed.rows[0]!.rowNumber, 2);
  });

  it('parses legacy .xls', async () => {
    const parsed = await parseCampaignFile('people.xls', await xlsBuffer([['Name', 'Phone'], ['Asha', '9876543210']]), limits);
    assert.equal(parsed.kind, 'xls');
    assert.deepEqual(parsed.headers, ['Name', 'Phone']);
    assert.equal(parsed.rows.length, 1);
  });

  it('rejects empty, oversize, unsupported, mismatched, corrupted and header-less files', async () => {
    await rejects(parseCampaignFile('a.csv', Buffer.alloc(0), limits), 'EMPTY_FILE');
    await rejects(parseCampaignFile('a.csv', Buffer.alloc(limits.maxBytes + 1, 97), limits), 'FILE_TOO_LARGE');
    await rejects(parseCampaignFile('a.exe', Buffer.from('MZ'), limits), 'UNSUPPORTED_TYPE');
    await rejects(parseCampaignFile('a.pdf', Buffer.from('%PDF'), limits), 'UNSUPPORTED_TYPE');
    await rejects(parseCampaignFile('a.xlsx', Buffer.from('not a zip at all'), limits), 'CORRUPT_FILE');
    await rejects(parseCampaignFile('a.csv', await xlsxBuffer([['Name'], ['x']]), limits), 'TYPE_MISMATCH');
    await rejects(parseCampaignFile('a.xls', await xlsxBuffer([['Name'], ['x']]), limits), 'TYPE_MISMATCH');
    await rejects(parseCampaignFile('a.csv', Buffer.from('a,b\u0000c'), limits), 'CORRUPT_FILE');
    await rejects(parseCampaignFile('a.xlsx', Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('truncated garbage')]), limits), 'CORRUPT_FILE');
    await rejects(parseCampaignFile('a.csv', Buffer.from('Name,Phone\n'), limits), 'NO_DATA');
  });

  it('enforces row and column limits', async () => {
    const many = 'Phone\n' + Array.from({ length: 60 }, (_, i) => `98765${String(10000 + i)}`).join('\n');
    await rejects(parseCampaignFile('a.csv', Buffer.from(many), limits), 'TOO_MANY_ROWS');
    const wide = Array.from({ length: 30 }, (_, i) => `c${i}`).join(',') + '\n' + Array.from({ length: 30 }, () => '1').join(',');
    await rejects(parseCampaignFile('a.csv', Buffer.from(wide), limits), 'TOO_MANY_COLUMNS');
  });

  it('makes duplicate and blank headers unambiguous', async () => {
    const parsed = await parseCampaignFile('a.csv', Buffer.from('Phone,,Phone\n1,2,3'), limits);
    assert.deepEqual(parsed.headers, ['Phone', 'Column 2', 'Phone (2)']);
  });

  it('detects the format from content, not only the extension', () => {
    assert.equal(detectFileKind('x.csv', Buffer.from('a,b')), 'csv');
    assert.throws(() => detectFileKind('x.html', Buffer.from('<html>')), CampaignFileError);
  });

  it('parses RFC 4180 edge cases', () => {
    assert.deepEqual(parseCsvText('a,"b ""q"" c",\n1,2,3'), [['a', 'b "q" c', ''], ['1', '2', '3']]);
  });

  it('suggests the phone / name / email columns', () => {
    assert.deepEqual(suggestColumnMapping(['Candidate Name', 'WhatsApp Number', 'Email ID']), {
      phoneColumn: 'WhatsApp Number',
      nameColumn: 'Candidate Name',
      emailColumn: 'Email ID',
    });
    assert.equal(suggestColumnMapping(['foo', 'bar']).phoneColumn, null);
  });

  it('reads limits from the environment', () => {
    const configured = fileLimitsFromEnv({ WHATSAPP_CAMPAIGN_MAX_FILE_BYTES: '2048', WHATSAPP_CAMPAIGN_MAX_ROWS: '10' });
    assert.equal(configured.maxBytes, 2048);
    assert.equal(configured.maxRows, 10);
    assert.ok(fileLimitsFromEnv({}).maxBytes > 1024 * 1024);
  });
});
