/**
 * Application SMTP quota — flag-isolated OTP blocking with an in-memory SQL double.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { aiUsageDayStart } from '@careerbridge/shared';
import { formatIstDayKey } from './smtp-day-key';
import { SmtpQuotaService } from './smtp-quota.service';

type CounterRow = { reserved_count: number; confirmed_count: number };

function makePrisma(rows: Map<string, CounterRow>) {
  const resolveKey = (values: unknown[]) => {
    const asString = values.find((v) => typeof v === 'string') as string | undefined;
    if (asString) return asString;
    const asDate = values.find((v) => v instanceof Date) as Date | undefined;
    return formatIstDayKey(asDate || aiUsageDayStart());
  };

  const runSql = (strings: TemplateStringsArray, values: unknown[]) => {
    const sql = strings.join('?');
    const key = resolveKey(values);
    if (!rows.has(key)) rows.set(key, { reserved_count: 0, confirmed_count: 0 });
    const row = rows.get(key)!;

    if (sql.includes('SELECT') && sql.includes('reserved_count') && !sql.includes('UPDATE') && !sql.includes('INSERT')) {
      return [{ reserved_count: row.reserved_count }];
    }
    if (sql.includes('UPDATE') && sql.includes('confirmed_count') && !sql.includes('INSERT')) {
      row.confirmed_count += 1;
      return [];
    }
    if (sql.includes('DO NOTHING')) {
      return [];
    }
    if (sql.includes('WHERE') && sql.includes('reserved_count') && sql.includes('<')) {
      const soft = Number(values.find((v) => typeof v === 'number'));
      if (Number.isFinite(soft) && row.reserved_count < soft) {
        row.reserved_count += 1;
        return [{ reserved_count: row.reserved_count }];
      }
      return [];
    }
    if (sql.includes('reserved_count') && sql.includes('+ 1')) {
      row.reserved_count += 1;
      return [{ reserved_count: row.reserved_count }];
    }
    return [];
  };

  return {
    $queryRaw: (strings: TemplateStringsArray, ...values: unknown[]) => Promise.resolve(runSql(strings, values)),
    $executeRaw: (strings: TemplateStringsArray, ...values: unknown[]) => {
      runSql(strings, values);
      return Promise.resolve(1);
    },
  };
}

function harness(opts: { soft?: number; hard?: number; reserved?: number; waterfall?: boolean } = {}) {
  const rows = new Map<string, CounterRow>();
  if (opts.reserved != null) {
    rows.set(formatIstDayKey(aiUsageDayStart()), {
      reserved_count: opts.reserved,
      confirmed_count: 0,
    });
  }
  const config = {
    get: (key: string) => {
      if (key === 'AUTH_EMAIL_DAILY_SOFT_STOP') return String(opts.soft ?? 450);
      if (key === 'AUTH_EMAIL_DAILY_LIMIT') return String(opts.hard ?? 500);
      if (key === 'AUTH_OTP_WATERFALL_ENABLED') return opts.waterfall ? 'true' : 'false';
      return undefined;
    },
  };
  const svc = new SmtpQuotaService(makePrisma(rows) as any, config as any);
  return { svc, rows };
}

describe('SmtpQuotaService flag isolation', () => {
  it('flag off: OTP reserve at 450 still allowed (legacy delivery preserved)', async () => {
    const { svc } = harness({ reserved: 450, waterfall: false });
    const result = await svc.reserve('otp');
    assert.equal(result.outcome, 'allowed');
    assert.equal(await svc.canInitiateOtpEmail(), true);
  });

  it('flag on: soft_stop at 450 blocks OTP initiate', async () => {
    const { svc } = harness({ reserved: 450, waterfall: true });
    assert.equal(await svc.canInitiateOtpEmail(), false);
    const result = await svc.reserve('otp');
    assert.equal(result.outcome, 'soft_stop');
  });

  it('flag on: hard_limit at 500 blocks OTP', async () => {
    const { svc } = harness({ reserved: 500, waterfall: true });
    const result = await svc.reserve('otp');
    assert.equal(result.outcome, 'hard_limit');
  });

  it('flag on: 449 allows one more OTP reserve', async () => {
    const { svc } = harness({ reserved: 449, waterfall: true });
    const a = await svc.reserve('otp');
    assert.equal(a.outcome, 'allowed');
    assert.equal(a.reservedCount, 450);
  });

  it('transactional email continues at soft and hard thresholds', async () => {
    const soft = harness({ reserved: 450, waterfall: true });
    assert.equal((await soft.svc.reserve('transactional')).outcome, 'allowed');
    const hard = harness({ reserved: 500, waterfall: true });
    assert.equal((await hard.svc.reserve('transactional')).outcome, 'allowed');
  });

  it('flag off still accounts (increments) OTP traffic', async () => {
    const { svc } = harness({ reserved: 10, waterfall: false });
    const result = await svc.reserve('otp');
    assert.equal(result.outcome, 'allowed');
    assert.equal(result.reservedCount, 11);
  });

  it('concurrent OTP reserves cannot all pass soft stop when flag on', async () => {
    const { svc } = harness({ reserved: 448, waterfall: true });
    const results = await Promise.all([svc.reserve('otp'), svc.reserve('otp'), svc.reserve('otp')]);
    assert.equal(results.filter((r) => r.outcome === 'allowed').length, 2);
    assert.equal(results.filter((r) => r.outcome !== 'allowed').length, 1);
  });
});
