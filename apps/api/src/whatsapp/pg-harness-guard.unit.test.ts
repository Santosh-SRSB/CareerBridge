/**
 * The PostgreSQL test harness must refuse anything that is not clearly disposable — in particular a
 * local port that is really a tunnel (Cloud SQL proxy, ssh -L) to a shared database.
 * Pure string checks: no database is contacted.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { assertDisposable } from './pg-test/pg-harness';

const url = (host: string, db: string, port = 5432) => `postgresql://wa_user@${host}:${port}/${db}`;
const OPT_IN = { WA_PG_ALLOW_ANY_LOCAL_TEST_DB: '1' };

describe('pg harness — assertDisposable', () => {
  it('accepts the dedicated disposable database on a local host (what CI uses)', () => {
    for (const host of ['127.0.0.1', 'localhost', '[::1]']) {
      assert.doesNotThrow(() => assertDisposable(url(host, 'wa_idem_test'), {}), host);
    }
    assert.doesNotThrow(() => assertDisposable(url('127.0.0.1', 'wa_idem_test_2'), {}));
  });

  it('refuses a local tunnel to a database merely named like *test* unless explicitly opted in', () => {
    for (const db of ['careerbridge_test', 'test', 'prod_test_copy', 'TEST', 'careerbridge_dev_test']) {
      assert.throws(() => assertDisposable(url('127.0.0.1', db, 15432), {}), /refusing to run/, db);
      assert.throws(() => assertDisposable(url('localhost', db), { WA_PG_ALLOW_ANY_LOCAL_TEST_DB: '0' }), /refusing to run/, db);
      assert.throws(() => assertDisposable(url('localhost', db), { WA_PG_ALLOW_ANY_LOCAL_TEST_DB: 'true' }), /refusing to run/, `${db} (only "1" opts in)`);
    }
  });

  it('the explicit opt-in allows a local database whose name contains "test" — and nothing else', () => {
    assert.doesNotThrow(() => assertDisposable(url('127.0.0.1', 'careerbridge_test'), OPT_IN));
    assert.throws(() => assertDisposable(url('127.0.0.1', 'careerbridge_dev'), OPT_IN), /refusing to run/);
    assert.throws(() => assertDisposable(url('127.0.0.1', 'postgres'), OPT_IN), /refusing to run/);
    assert.throws(() => assertDisposable(url('127.0.0.1', ''), OPT_IN), /refusing to run/);
  });

  it('never accepts a non-local host, with or without the opt-in', () => {
    for (const host of ['10.0.0.5', 'db.internal', 'careerbridge-dev-db.example.com', '34.93.1.2', '127.0.0.1.evil.example']) {
      assert.throws(() => assertDisposable(url(host, 'wa_idem_test'), {}), /refusing to run/, host);
      assert.throws(() => assertDisposable(url(host, 'wa_idem_test'), OPT_IN), /refusing to run/, `${host} + opt-in`);
      assert.throws(() => assertDisposable(url(host, 'careerbridge_test'), OPT_IN), /refusing to run/, `${host} + opt-in`);
    }
  });

  it('refuses query parameters that can redirect the connection away from the checked host', () => {
    for (const query of [
      '?host=/cloudsql/proj:asia-south1:dev-db',
      '?HOST=db.example.com',
      '?hostaddr=34.93.1.2',
      '?socket=/tmp/.s.PGSQL.5432',
      '?service=prod',
      '?port=5433',
      '?sslmode=disable&host=10.0.0.5',
    ]) {
      assert.throws(() => assertDisposable(`${url('127.0.0.1', 'wa_idem_test')}${query}`, {}), /refusing to run/, query);
      assert.throws(() => assertDisposable(`${url('127.0.0.1', 'careerbridge_test')}${query}`, OPT_IN), /refusing to run/, `${query} + opt-in`);
    }
    for (const query of ['?connect_timeout=5', '?connection_limit=5&pool_timeout=10', '?schema=public&sslmode=disable']) {
      assert.doesNotThrow(() => assertDisposable(`${url('127.0.0.1', 'wa_idem_test')}${query}`, {}), query);
    }
  });

  it('is not fooled by look-alike names or encodings', () => {
    for (const db of ['wa_idem_testing-prod', 'wa_idem_test;drop', 'xwa_idem_test', 'wa_idem_test%2Fprod', 'prod%5Fwa_idem_test']) {
      assert.throws(() => assertDisposable(url('127.0.0.1', db), {}), /refusing to run/, db);
    }
  });
});
