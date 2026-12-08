/**
 * Decompression-bomb guard for uploaded workbooks. An .xlsx is a zip: a few hundred KB can expand to hundreds of MB.
 * The default test only needs the cheap case (just over the cap). Set CAMPAIGN_BOMB_PROFILE=1 to print parse time and
 * peak memory for workbooks below the cap, which is how the cap was sized.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import { parseCampaignFile, fileLimitsFromEnv, CampaignFileError, MAX_UNCOMPRESSED_BYTES } from './campaign-file.util';

const CT =
  '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>';
const RELS =
  '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>';
const WB =
  '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>';
const WB_RELS =
  '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>';

/** A workbook whose sheet XML is `targetBytes` long: one real data row followed by formatting-only rows. */
async function workbookOfSize(targetBytes: number, mode: 'blank' | 'rows' = 'blank') {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', CT);
  zip.file('_rels/.rels', RELS);
  zip.file('xl/workbook.xml', WB);
  zip.file('xl/_rels/workbook.xml.rels', WB_RELS);
  const head =
    '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Phone</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>9876543210</t></is></c></row>';
  const tail = '</sheetData></worksheet>';
  const need = Math.max(0, targetBytes - head.length - tail.length);
  // 'rows': formatting-only rows (what a bloated real-world workbook looks like), far costlier to parse than blanks.
  const unit = Buffer.from('<row r="000000"><c r="A1" s="1"/><c r="B1" s="1"/></row>');
  const filler = mode === 'blank' ? Buffer.alloc(need, ' ') : Buffer.concat(Array.from({ length: Math.floor(need / unit.length) }, (_v, i) => Buffer.from(`<row r="${i + 3}"><c r="A1" s="1"/><c r="B1" s="1"/></row>`)));
  zip.file('xl/worksheets/sheet1.xml', Buffer.concat([Buffer.from(head), filler, Buffer.from(tail)]));
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 9 } });
}

describe('workbook decompression bomb', () => {
  it('rejects a small upload that expands past the cap, without parsing it', async () => {
    const buf = await workbookOfSize(MAX_UNCOMPRESSED_BYTES + 5 * 1024 * 1024);
    assert.ok(buf.length < 2 * 1024 * 1024, `fixture should be tiny on the wire, was ${buf.length} bytes`);
    assert.ok(buf.length <= fileLimitsFromEnv().maxBytes, 'must pass the upload size cap so only the expansion guard stops it');
    const started = Date.now();
    await assert.rejects(
      () => parseCampaignFile('bomb.xlsx', buf, fileLimitsFromEnv()),
      (err: unknown) => err instanceof CampaignFileError && err.code === 'CORRUPT_FILE',
    );
    assert.ok(Date.now() - started < 10_000, 'rejection must be fast');
  });

  it('rejects row-bloated workbooks above the cap, and the cap is configurable', async () => {
    const buf = await workbookOfSize(MAX_UNCOMPRESSED_BYTES + 1024 * 1024, 'rows');
    await assert.rejects(
      () => parseCampaignFile('bloated.xlsx', buf, fileLimitsFromEnv()),
      (err: unknown) => err instanceof CampaignFileError && err.code === 'CORRUPT_FILE',
    );
    assert.equal(fileLimitsFromEnv({ WHATSAPP_CAMPAIGN_MAX_UNCOMPRESSED_BYTES: '1000' }).maxUncompressedBytes, 1000);
    assert.equal(fileLimitsFromEnv({}).maxUncompressedBytes, MAX_UNCOMPRESSED_BYTES);
  });

  it('legacy .xls that declares a million-row used range is clipped, not walked', async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const XLSX = require('xlsx');
    const ws = XLSX.utils.aoa_to_sheet([['Phone'], ['9876543210']]);
    ws['!ref'] = 'A1:T400000'; // far beyond the 4x row-count allowance, while keeping the fixture cheap to write
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'S');
    const buf: Buffer = XLSX.write(wb, { type: 'buffer', bookType: 'biff8' });
    const started = Date.now();
    const parsed = await parseCampaignFile('wide.xls', buf, fileLimitsFromEnv()).catch((e: unknown) => e);
    assert.ok(Date.now() - started < 15_000, 'must finish quickly');
    // Either parsed with the real data or refused cleanly; it must never hang or exhaust memory.
    if (parsed instanceof Error) assert.ok(parsed instanceof CampaignFileError);
    else assert.ok(parsed.rows.length >= 1);
  });

  it('still accepts a normal workbook', async () => {
    const buf = await workbookOfSize(4 * 1024);
    const parsed = await parseCampaignFile('ok.xlsx', buf, fileLimitsFromEnv());
    assert.equal(parsed.rows.length, 1);
  });

  it('profiles parse cost below the cap (CAMPAIGN_BOMB_PROFILE=1)', { skip: process.env.CAMPAIGN_BOMB_PROFILE !== '1' }, async () => {
    for (const mb of [5, 20, 50, 100]) {
      const buf = await workbookOfSize(mb * 1024 * 1024, 'rows');
      global.gc?.();
      let peak = process.memoryUsage().rss;
      const timer = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 25);
      const started = Date.now();
      let outcome: string;
      try {
        const parsed = await parseCampaignFile('big.xlsx', buf, fileLimitsFromEnv());
        outcome = `parsed ${parsed.rows.length} row(s)`;
      } catch (err) {
        outcome = `rejected ${(err as Error).message.slice(0, 60)}`;
      }
      clearInterval(timer);
      console.log(`PROFILE ${mb} MB sheet XML (zip ${(buf.length / 1024).toFixed(0)} KB): ${outcome}; ${Date.now() - started} ms; peak RSS ${(peak / 1048576).toFixed(0)} MB`);
    }
  });
});
