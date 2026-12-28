import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { aiUsageDayStart } from '@careerbridge/shared';
import { formatIstDayKey } from './smtp-day-key';

describe('formatIstDayKey', () => {
  it('formats IST midnight as naive UTC wall-clock', () => {
    const day = aiUsageDayStart(new Date('2026-12-15T12:00:00.000Z'));
    const key = formatIstDayKey(day);
    assert.match(key, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/);
    assert.equal(key, day.toISOString().replace('T', ' ').replace('Z', ''));
    assert.ok(!key.includes('Z'));
    assert.ok(!key.includes('T'));
  });

  it('splits across IST midnight boundary', () => {
    const after = aiUsageDayStart(new Date());
    const before = new Date(after.getTime() - 1);
    const dayBefore = aiUsageDayStart(before);
    const dayAfter = aiUsageDayStart(new Date(after.getTime() + 1));
    assert.notEqual(formatIstDayKey(dayBefore), formatIstDayKey(dayAfter));
    assert.equal(formatIstDayKey(dayAfter), formatIstDayKey(after));
  });

  it('rejects invalid dates', () => {
    assert.throws(() => formatIstDayKey(new Date(Number.NaN)));
  });
});
