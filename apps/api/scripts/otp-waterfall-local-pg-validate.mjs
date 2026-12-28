/**
 * Disposable local PostgreSQL validation for OTP waterfall remediation.
 * - Migration drift guards (accept correct / fail incorrect)
 * - Explicit IST day_key across session timezones
 * - Concurrent increments
 *
 * Does not touch DEV/PROD. Requires PostgreSQL 18 binaries (Windows path below).
 */
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import { pathToFileURL } from 'url';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const apiRoot = path.join(__dirname, '..');
const require = createRequire(pathToFileURL(path.join(apiRoot, 'package.json')).href);
const { PrismaClient } = require(path.join(apiRoot, 'generated', 'prisma'));

const PG_BIN = 'C:\\Program Files\\PostgreSQL\\18\\bin';
const PORT = 54341;
const ROLE = 'cb_otp_remediation';
const DATA = path.join(process.env.TEMP || '/tmp', 'cb_otp_waterfall_remediation_pg');
const MIGRATION_SQL = path.join(
  apiRoot,
  'prisma/migrations/20261215120000_otp_waterfall_delivery/migration.sql',
);

function psql(db, sql, extraEnv = {}) {
  // Prefer -f to avoid shell/quote mangling of identifiers like "OtpDeliveryChannel".
  const tmp = path.join(
    process.env.TEMP || '/tmp',
    `cb_otp_sql_${Date.now()}_${Math.random().toString(16).slice(2)}.sql`,
  );
  fs.writeFileSync(tmp, sql, 'utf8');
  try {
    return psqlFile(db, tmp, extraEnv);
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
  }
}

function psqlFile(db, file, extraEnv = {}) {
  return spawnSync(
    path.join(PG_BIN, 'psql.exe'),
    ['-h', '127.0.0.1', '-p', String(PORT), '-U', ROLE, '-d', db, '-v', 'ON_ERROR_STOP=1', '-f', file],
    { encoding: 'utf8', env: { ...process.env, PGCONNECT_TIMEOUT: '5', ...extraEnv } },
  );
}

/** Scalar query with tuples-only output. */
function psqlScalar(db, sql) {
  const r = spawnSync(
    path.join(PG_BIN, 'psql.exe'),
    [
      '-h',
      '127.0.0.1',
      '-p',
      String(PORT),
      '-U',
      ROLE,
      '-d',
      db,
      '-v',
      'ON_ERROR_STOP=1',
      '-t',
      '-A',
      '-c',
      sql,
    ],
    { encoding: 'utf8', env: { ...process.env, PGCONNECT_TIMEOUT: '5' } },
  );
  return r;
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function formatIstDayKey(dayIst) {
  return dayIst.toISOString().replace('T', ' ').replace('Z', '');
}

const IST_OFFSET_MS = 330 * 60 * 1000;
function aiUsageDayStart(now = new Date()) {
  const ist = new Date(now.getTime() + IST_OFFSET_MS);
  const midnightIst = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate());
  return new Date(midnightIst - IST_OFFSET_MS);
}

function isReady() {
  const r = spawnSync(
    path.join(PG_BIN, 'pg_isready.exe'),
    ['-h', '127.0.0.1', '-p', String(PORT), '-U', ROLE],
    { encoding: 'utf8' },
  );
  return r.status === 0;
}

async function ensureCluster() {
  const pgCtl = path.join(PG_BIN, 'pg_ctl.exe');
  const initdb = path.join(PG_BIN, 'initdb.exe');
  if (isReady()) {
    console.log('cluster already accepting connections');
    return;
  }
  if (fs.existsSync(path.join(DATA, 'postmaster.pid'))) {
    spawnSync(pgCtl, ['-D', DATA, '-m', 'fast', 'stop'], { encoding: 'utf8' });
  }
  if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true });
  let r = spawnSync(initdb, ['-D', DATA, '-U', ROLE, '-A', 'trust', '-E', 'UTF8', '--locale=C'], {
    encoding: 'utf8',
  });
  assert(r.status === 0, `initdb failed: ${r.stderr || r.stdout}`);
  r = spawnSync(
    pgCtl,
    [
      '-D',
      DATA,
      '-o',
      `-p ${PORT} -c listen_addresses=127.0.0.1 -c max_connections=80 -c fsync=off`,
      '-l',
      path.join(process.env.TEMP || '/tmp', 'cb_otp_remediation.log'),
      '-w',
      'start',
    ],
    // The server inherits piped handles on Windows, which would keep spawnSync waiting forever.
    { stdio: 'ignore' },
  );
  assert(r.status === 0, `pg_ctl start failed (exit ${r.status}); see cb_otp_remediation.log`);
  assert(isReady(), 'cluster not ready after start');
}

function stopCluster() {
  spawnSync(path.join(PG_BIN, 'pg_ctl.exe'), ['-D', DATA, '-m', 'fast', 'stop'], {
    encoding: 'utf8',
  });
}

function createDb(name) {
  dropDb(name);
  const r = spawnSync(
    path.join(PG_BIN, 'psql.exe'),
    ['-h', '127.0.0.1', '-p', String(PORT), '-U', ROLE, '-d', 'postgres', '-c', `CREATE DATABASE "${name}"`],
    { encoding: 'utf8', env: { ...process.env, PGCONNECT_TIMEOUT: '5' } },
  );
  assert(r.status === 0, `CREATE DATABASE ${name}: ${r.stderr || r.stdout}`);
}

function dropDb(name) {
  spawnSync(
    path.join(PG_BIN, 'psql.exe'),
    [
      '-h',
      '127.0.0.1',
      '-p',
      String(PORT),
      '-U',
      ROLE,
      '-d',
      'postgres',
      '-c',
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='${name}' AND pid<>pg_backend_pid()`,
    ],
    { encoding: 'utf8' },
  );
  spawnSync(
    path.join(PG_BIN, 'psql.exe'),
    ['-h', '127.0.0.1', '-p', String(PORT), '-U', ROLE, '-d', 'postgres', '-c', `DROP DATABASE IF EXISTS "${name}"`],
    { encoding: 'utf8' },
  );
}

function seedOtpRequests(db) {
  const r = psql(
    db,
    `
    DO $$ BEGIN
      CREATE TYPE "AuthPurpose" AS ENUM ('LOGIN','REGISTER','RESET_PASSWORD');
    EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    DO $$ BEGIN
      CREATE TYPE "OtpChannel" AS ENUM ('EMAIL','MOBILE');
    EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    CREATE TABLE IF NOT EXISTS otp_requests (
      id TEXT PRIMARY KEY,
      phone TEXT NOT NULL DEFAULT '',
      email TEXT,
      channel "OtpChannel" NOT NULL DEFAULT 'MOBILE',
      purpose "AuthPurpose" NOT NULL,
      otp_hash TEXT,
      payload_json TEXT,
      expires_at TIMESTAMP(3) NOT NULL,
      verified_at TIMESTAMP(3),
      attempt_count INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    `,
  );
  assert(r.status === 0, `seed otp_requests failed: ${r.stderr}`);
}

async function section(name, fn) {
  process.stdout.write(`\n## ${name}\n`);
  try {
    const result = await fn();
    console.log('PASS', result == null ? '' : JSON.stringify(result));
    return { name, ok: true, result };
  } catch (err) {
    console.log('FAIL', err instanceof Error ? err.message : String(err));
    return { name, ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function main() {
  process.env.AUTH_OTP_WATERFALL_ENABLED = 'false';
  const results = [];
  await ensureCluster();

  try {
    // --- Guard: wrong enum labels fail ---
    results.push(
      await section('migration_rejects_wrong_enum_labels', async () => {
        const db = `otp_mig_bad_enum_${Date.now()}`;
        createDb(db);
        seedOtpRequests(db);
        psql(db, `CREATE TYPE "OtpDeliveryChannel" AS ENUM ('EMAIL', 'SMS')`);
        const r = psqlFile(db, MIGRATION_SQL);
        assert(r.status !== 0, 'expected migration failure for wrong enum');
        assert(
          /OtpDeliveryChannel exists with unexpected labels/i.test(r.stderr + r.stdout),
          `unexpected error text: ${r.stderr}`,
        );
        dropDb(db);
        return { exit: r.status };
      }),
    );

    // --- Guard: wrong FK delete action fails ---
    results.push(
      await section('migration_rejects_wrong_fk_actions', async () => {
        const db = `otp_mig_bad_fk_${Date.now()}`;
        createDb(db);
        seedOtpRequests(db);
        // Apply a stripped create without our FK, then add wrong FK, then run full migration
        const r0 = psqlFile(db, MIGRATION_SQL);
        assert(r0.status === 0, `baseline migrate failed: ${r0.stderr}`);
        psql(
          db,
          `ALTER TABLE otp_delivery_attempts DROP CONSTRAINT otp_delivery_attempts_otp_request_id_fkey;
           ALTER TABLE otp_delivery_attempts
             ADD CONSTRAINT otp_delivery_attempts_otp_request_id_fkey
             FOREIGN KEY (otp_request_id) REFERENCES otp_requests(id)
             ON DELETE RESTRICT ON UPDATE CASCADE;`,
        );
        const r = psqlFile(db, MIGRATION_SQL);
        assert(r.status !== 0, 'expected FK drift failure');
        assert(/otp_delivery_attempts_otp_request_id_fkey incompatible/i.test(r.stderr + r.stdout), r.stderr);
        dropDb(db);
        return { exit: r.status };
      }),
    );

    // --- Guard: incompatible table columns fail ---
    results.push(
      await section('migration_rejects_incompatible_table', async () => {
        const db = `otp_mig_bad_tbl_${Date.now()}`;
        createDb(db);
        seedOtpRequests(db);
        psql(
          db,
          `CREATE TABLE otp_email_daily_counters (
             day_ist TEXT PRIMARY KEY,
             reserved_count INTEGER NOT NULL DEFAULT 0,
             confirmed_count INTEGER NOT NULL DEFAULT 0,
             updated_at TIMESTAMP(3) NOT NULL
           );`,
        );
        const r = psqlFile(db, MIGRATION_SQL);
        assert(r.status !== 0, 'expected table drift failure');
        assert(/otp_email_daily_counters\.day_ist incompatible/i.test(r.stderr + r.stdout), r.stderr);
        dropDb(db);
        return { exit: r.status };
      }),
    );

    // --- Happy path: migrate twice (idempotent accept) ---
    const happyDb = `otp_mig_ok_${Date.now()}`;
    results.push(
      await section('migration_accepts_correct_and_is_reentrant', async () => {
        createDb(happyDb);
        seedOtpRequests(happyDb);
        const r1 = psqlFile(happyDb, MIGRATION_SQL);
        assert(r1.status === 0, `first migrate failed: ${r1.stderr}`);
        const r2 = psqlFile(happyDb, MIGRATION_SQL);
        assert(r2.status === 0, `second migrate failed: ${r2.stderr}`);
        const fk = psql(
          happyDb,
          `SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname='otp_delivery_attempts_otp_request_id_fkey'`,
        );
        assert(fk.status === 0);
        assert(/ON UPDATE CASCADE ON DELETE CASCADE/.test(fk.stdout), fk.stdout);
        return { fk: fk.stdout.trim() };
      }),
    );

    // --- Explicit day key across timezones ---
    results.push(
      await section('smtp_day_key_independent_of_session_tz', async () => {
        const dayIst = aiUsageDayStart(new Date('2026-06-15T12:00:00.000Z'));
        const dayKey = formatIstDayKey(dayIst);
        const url = `postgresql://${ROLE}@127.0.0.1:${PORT}/${happyDb}`;
        const zones = ['UTC', 'Asia/Kolkata', 'America/New_York'];
        const counts = {};
        for (const tz of zones) {
          const prisma = new PrismaClient({ datasources: { db: { url } } });
          try {
            await prisma.$executeRawUnsafe(`SET TIME ZONE '${tz}'`);
            await prisma.$executeRaw`
              INSERT INTO "otp_email_daily_counters" ("day_ist", "reserved_count", "confirmed_count", "updated_at")
              VALUES (${dayKey}::timestamp, 1, 0, CLOCK_TIMESTAMP())
              ON CONFLICT ("day_ist") DO UPDATE
              SET "reserved_count" = "otp_email_daily_counters"."reserved_count" + 1,
                  "updated_at" = CLOCK_TIMESTAMP()
            `;
          } finally {
            await prisma.$disconnect();
          }
        }
        const check = psqlScalar(
          happyDb,
          `SELECT reserved_count::text FROM otp_email_daily_counters WHERE day_ist = '${dayKey}'::timestamp`,
        );
        assert(check.status === 0, check.stderr || check.stdout);
        const reserved = Number(String(check.stdout).trim());
        assert(reserved === zones.length, `expected ${zones.length} increments on one row, got ${reserved} (out=${check.stdout})`);
        return { reserved, dayKey, zones };
      }),
    );

    // --- Concurrent increments ---
    results.push(
      await section('smtp_concurrent_increments_explicit_key', async () => {
        const dayIst = new Date(aiUsageDayStart().getTime() + 3 * 86400000);
        const dayKey = formatIstDayKey(dayIst);
        const url = `postgresql://${ROLE}@127.0.0.1:${PORT}/${happyDb}`;
        const n = 25;
        const clients = Array.from({ length: n }, () => new PrismaClient({ datasources: { db: { url } } }));
        try {
          await Promise.all(
            clients.map((c) =>
              c.$executeRaw`
                INSERT INTO "otp_email_daily_counters" ("day_ist", "reserved_count", "confirmed_count", "updated_at")
                VALUES (${dayKey}::timestamp, 1, 0, CLOCK_TIMESTAMP())
                ON CONFLICT ("day_ist") DO UPDATE
                SET "reserved_count" = "otp_email_daily_counters"."reserved_count" + 1,
                    "updated_at" = CLOCK_TIMESTAMP()
              `,
            ),
          );
        } finally {
          await Promise.all(clients.map((c) => c.$disconnect()));
        }
        const check = psqlScalar(
          happyDb,
          `SELECT reserved_count::text FROM otp_email_daily_counters WHERE day_ist = '${dayKey}'::timestamp`,
        );
        assert(check.status === 0, check.stderr || check.stdout);
        const reserved = Number(String(check.stdout).trim());
        assert(reserved === n, `lost updates: ${reserved}`);
        return { concurrentConnections: n, reserved };
      }),
    );

    // Preflight OK on happy db
    results.push(
      await section('schema_preflight_ok', async () => {
        const r = spawnSync(process.execPath, [path.join(__dirname, 'otp-waterfall-schema-preflight.cjs')], {
          encoding: 'utf8',
          env: {
            ...process.env,
            DATABASE_URL: `postgresql://${ROLE}@127.0.0.1:${PORT}/${happyDb}?schema=public`,
          },
        });
        assert(r.status === 0, r.stderr || r.stdout);
        assert(/PREFLIGHT_OK/.test(r.stdout));
        return { exit: r.status };
      }),
    );

    dropDb(happyDb);
  } finally {
    stopCluster();
  }

  const failed = results.filter((r) => !r.ok);
  console.log('\n## SUMMARY');
  console.log(JSON.stringify({ passed: results.length - failed.length, failed: failed.length, results }, null, 2));
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  try {
    stopCluster();
  } catch {
    /* ignore */
  }
  process.exit(1);
});
