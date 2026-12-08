/**
 * Isolated PostgreSQL for the WhatsApp idempotency integration tests.
 *
 * NEVER touches a shared database:
 *  - by default it starts a throwaway cluster (initdb into the OS temp dir, random port, trust auth,
 *    listening on 127.0.0.1 only) and deletes it afterwards;
 *  - WA_PG_URL may point at an existing *disposable* database instead; its host must be local and its
 *    name must be `wa_idem_test…` (any other local "*test*" database needs the explicit opt-in
 *    WA_PG_ALLOW_ANY_LOCAL_TEST_DB=1), otherwise the harness refuses to run.
 *
 * The schema is generated from prisma/schema.prisma (`prisma migrate diff`), so it is exactly what the
 * application expects, including the new unique index. Only two things differ from production: the
 * pgvector columns are created as TEXT (the extension is not installed on dev machines) and the two
 * foreign keys from whatsapp_messages to candidates/interviews are dropped, so the tests do not need
 * to build a full employer/job/application graph.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

const API_ROOT = path.resolve(__dirname, '..', '..', '..');

export type PgHandle = {
  url: string;
  stop: () => Promise<void>;
};

function findPgBin(): string | null {
  const fromEnv = process.env.PG_BIN;
  const exe = process.platform === 'win32' ? '.exe' : '';
  if (fromEnv && existsSync(path.join(fromEnv, `initdb${exe}`))) return fromEnv;
  const roots =
    process.platform === 'win32'
      ? ['C:\\Program Files\\PostgreSQL']
      : ['/usr/lib/postgresql', '/opt/homebrew/opt', '/usr/local/opt'];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    const versions = readdirSync(root).sort().reverse();
    for (const version of versions) {
      for (const candidate of [path.join(root, version, 'bin'), path.join(root, version)]) {
        if (existsSync(path.join(candidate, `initdb${exe}`))) return candidate;
      }
    }
  }
  return null;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

const BENIGN_URL_PARAMS = new Set(['connect_timeout', 'pool_timeout', 'connection_limit', 'schema', 'sslmode']);

/** The only database name accepted without an explicit opt-in (CI uses `wa_idem_test`). */
const DISPOSABLE_DB_NAME = /^wa_idem_test[a-z0-9_]*$/;

/**
 * Refuses anything that is not clearly disposable. A local port can be a tunnel to a real database
 * (Cloud SQL proxy), so "local host + the name contains test" is not enough: the name must match
 * `wa_idem_test…`. A different local *test* database needs the explicit opt-in
 * WA_PG_ALLOW_ANY_LOCAL_TEST_DB=1 (the host must still be local and the name must contain "test").
 */
export function assertDisposable(url: string, env: NodeJS.ProcessEnv = process.env) {
  const parsed = new URL(url);
  const local = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(parsed.hostname);
  const name = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
  // Prisma/libpq let query parameters override the URL's host (`?host=/cloudsql/…`, `?socket=…`): only
  // plain tuning parameters are accepted, so the host that was checked is the host that is used.
  const unsafeParam = [...parsed.searchParams.keys()].some((key) => !BENIGN_URL_PARAMS.has(key.toLowerCase()));
  if (local && !unsafeParam) {
    if (DISPOSABLE_DB_NAME.test(name)) return;
    if (env.WA_PG_ALLOW_ANY_LOCAL_TEST_DB === '1' && /test/i.test(name)) return;
  }
  throw new Error(
    'WA_PG_URL must be a LOCAL database named "wa_idem_test…" (or, with WA_PG_ALLOW_ANY_LOCAL_TEST_DB=1, any local database whose name contains "test"); refusing to run.',
  );
}

async function waitForServer(psql: string, port: number) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      execFileSync(psql, ['-h', '127.0.0.1', '-p', String(port), '-U', 'wa_test', '-d', 'postgres', '-Atc', 'select 1'], {
        stdio: 'ignore',
      });
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  throw new Error('throwaway PostgreSQL did not start');
}

function applySchema(psql: string, host: string, port: string, user: string, db: string, password = '') {
  const prismaCli = require.resolve('prisma/build/index.js', { paths: [API_ROOT] });
  let ddl = execFileSync(
    process.execPath,
    [prismaCli, 'migrate', 'diff', '--from-empty', '--to-schema-datamodel', 'prisma/schema.prisma', '--script'],
    { cwd: API_ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] },
  );
  ddl = ddl.replace(/vector\(\d+\)/g, 'TEXT');
  const ddlDir = mkdtempSync(path.join(tmpdir(), 'wa-ddl-'));
  const file = path.join(ddlDir, 'schema.sql');
  writeFileSync(file, ddl);
  const run = (args: string[]) =>
    execFileSync(psql, ['-h', host, '-p', port, '-U', user, '-d', db, '-v', 'ON_ERROR_STOP=1', ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...(password ? { PGPASSWORD: password } : {}) },
    });
  try {
    run(['-q', '-f', file]);
  } finally {
    rmSync(ddlDir, { recursive: true, force: true });
  }
  // Test-only: drop the two foreign keys so rows do not need a candidate / interview graph.
  // Mutation check (proves the tests can fail): WA_PG_MUTATE_DROP_UNIQUE=1 removes the unique index.
  if (process.env.WA_PG_MUTATE_DROP_UNIQUE === '1') {
    run(['-q', '-c', 'DROP INDEX whatsapp_messages_idempotency_key_key']);
  }
  run([
    '-q',
    '-c',
    `DO $$ DECLARE r record; BEGIN
       FOR r IN SELECT conname FROM pg_constraint
                WHERE conrelid = 'whatsapp_messages'::regclass AND contype = 'f'
       LOOP EXECUTE format('ALTER TABLE whatsapp_messages DROP CONSTRAINT %I', r.conname); END LOOP;
     END $$;`,
    '-c',
    'CREATE TABLE IF NOT EXISTS test_meta_calls (id bigserial primary key, at timestamptz default now(), payload jsonb)',
  ]);
}

/** null = PostgreSQL tooling is not available (callers skip with that reason). */
export async function startIsolatedPg(): Promise<PgHandle | null> {
  const bin = findPgBin();
  const exe = process.platform === 'win32' ? '.exe' : '';

  if (process.env.WA_PG_URL) {
    assertDisposable(process.env.WA_PG_URL);
    // psql from PG_BIN / an installed server, else from PATH (CI service container: client only).
    const psql = bin ? path.join(bin, `psql${exe}`) : 'psql';
    try {
      execFileSync(psql, ['--version'], { stdio: 'ignore' });
    } catch {
      return null;
    }
    const url = new URL(process.env.WA_PG_URL);
    applySchema(
      psql,
      url.hostname,
      url.port || '5432',
      decodeURIComponent(url.username),
      url.pathname.replace(/^\//, ''),
      decodeURIComponent(url.password),
    );
    return { url: process.env.WA_PG_URL, stop: async () => undefined };
  }

  if (!bin) return null;
  const psql = path.join(bin, `psql${exe}`);
  const dir = mkdtempSync(path.join(tmpdir(), 'wa-pg-'));
  const port = await freePort();
  execFileSync(path.join(bin, `initdb${exe}`), ['-D', dir, '-U', 'wa_test', '-A', 'trust', '-E', 'UTF8', '--locale=C'], {
    stdio: 'ignore',
  });
  const server: ChildProcess = spawn(
    path.join(bin, `postgres${exe}`),
    ['-D', dir, '-p', String(port), '-c', 'listen_addresses=127.0.0.1', '-c', 'max_connections=300', '-c', 'fsync=off'],
    { stdio: 'ignore' },
  );
  const stop = async () => {
    try {
      execFileSync(path.join(bin, `pg_ctl${exe}`), ['-D', dir, 'stop', '-m', 'immediate'], { stdio: 'ignore' });
    } catch {
      server.kill();
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* temp dir cleanup is best effort */
    }
  };
  try {
    await waitForServer(psql, port);
    execFileSync(psql, ['-h', '127.0.0.1', '-p', String(port), '-U', 'wa_test', '-d', 'postgres', '-c', 'CREATE DATABASE wa_idem_test'], {
      stdio: 'ignore',
    });
    applySchema(psql, '127.0.0.1', String(port), 'wa_test', 'wa_idem_test');
  } catch (err) {
    await stop();
    throw err;
  }
  return { url: `postgresql://wa_test@127.0.0.1:${port}/wa_idem_test?connection_limit=8`, stop };
}

