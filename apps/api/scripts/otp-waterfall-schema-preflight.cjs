#!/usr/bin/env node
/**
 * Read-only schema preflight for OTP waterfall objects (Prisma $queryRaw).
 * Does NOT mutate the database.
 *
 * Exit 0 = compatible / absent-or-matching
 * Exit 2 = incompatible drift
 * Exit 1 = usage / connection error
 *
 * Usage: DATABASE_URL=... node apps/api/scripts/otp-waterfall-schema-preflight.cjs
 */
'use strict';

const path = require('path');

function looksSharedRemote(url) {
  try {
    const u = new URL(url);
    const host = u.hostname || '';
    if (host === '127.0.0.1' || host === 'localhost' || host === '::1') return false;
    if (/cloudsql|googleapis|neon|supabase|amazonaws|\.rds\./i.test(url)) return true;
    if (/\./.test(host)) return true;
    return false;
  } catch {
    return true;
  }
}

function arraysEqual(a, b) {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

async function main() {
  const raw = process.env.DATABASE_URL;
  if (!raw) {
    console.error('DATABASE_URL is required');
    process.exit(1);
  }
  if (looksSharedRemote(raw)) {
    console.error('Refusing non-loopback / cloud-looking DATABASE_URL (safety)');
    process.exit(1);
  }

  // eslint-disable-next-line import/no-dynamic-require
  const { PrismaClient } = require(path.join(__dirname, '..', 'generated', 'prisma'));
  const prisma = new PrismaClient({ datasources: { db: { url: raw } } });
  const issues = [];

  try {
    const channel = await prisma.$queryRaw`
      SELECT e.enumlabel AS label
      FROM pg_type t
      JOIN pg_enum e ON e.enumtypid = t.oid
      WHERE t.typname = 'OtpDeliveryChannel'
      ORDER BY e.enumsortorder
    `;
    const channelLabels = channel.map((r) => r.label);
    if (
      channelLabels.length &&
      !arraysEqual(channelLabels, ['EMAIL', 'WHATSAPP', 'FIREBASE'])
    ) {
      issues.push(`OtpDeliveryChannel labels drift: ${JSON.stringify(channelLabels)}`);
    }

    const status = await prisma.$queryRaw`
      SELECT e.enumlabel AS label
      FROM pg_type t
      JOIN pg_enum e ON e.enumtypid = t.oid
      WHERE t.typname = 'OtpDeliveryAttemptStatus'
      ORDER BY e.enumsortorder
    `;
    const wantStatus = [
      'RESERVED',
      'SENT',
      'FAILED',
      'TIMED_OUT',
      'SKIPPED',
      'PENDING',
      'UNKNOWN',
    ];
    const statusLabels = status.map((r) => r.label);
    if (statusLabels.length && !arraysEqual(statusLabels, wantStatus)) {
      issues.push(`OtpDeliveryAttemptStatus labels drift: ${JSON.stringify(statusLabels)}`);
    }

    const fk = await prisma.$queryRaw`
      SELECT pg_get_constraintdef(oid) AS def, conrelid::regclass::text AS rel
      FROM pg_constraint
      WHERE conname = 'otp_delivery_attempts_otp_request_id_fkey'
    `;
    if (fk.length) {
      const expected =
        'FOREIGN KEY (otp_request_id) REFERENCES otp_requests(id) ON UPDATE CASCADE ON DELETE CASCADE';
      if (fk[0].def !== expected || fk[0].rel !== 'otp_delivery_attempts') {
        issues.push(`FK drift: rel=${fk[0].rel} def=${fk[0].def}`);
      }
    }
  } finally {
    await prisma.$disconnect();
  }

  if (issues.length) {
    console.error('PREFLIGHT_FAIL');
    for (const i of issues) console.error(i);
    process.exit(2);
  }
  console.log('PREFLIGHT_OK');
  process.exit(0);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
