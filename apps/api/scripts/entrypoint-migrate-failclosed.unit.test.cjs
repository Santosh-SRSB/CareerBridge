/**
 * Assert docker-entrypoint.sh is fail-closed on migrate deploy failure.
 * Does not execute the entrypoint or touch any database.
 */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { describe, it } = require('node:test');

const entry = fs.readFileSync(
  path.join(__dirname, '..', 'docker-entrypoint.sh'),
  'utf8',
);

describe('docker-entrypoint migrate fail-closed', () => {
  it('hard-fails when migrate deploy fails (no DEV soft-continue)', () => {
    assert.match(entry, /prisma migrate deploy/);
    assert.match(entry, /refusing to start \(fail-closed\)/);
    assert.doesNotMatch(
      entry,
      /continuing boot \(DEV soft path\)/,
      'DEV migrate soft-continue must be removed',
    );
    assert.doesNotMatch(
      entry,
      /migrate deploy failed on DEV after repair; continuing boot/,
    );
  });

  it('does not start API before migrate success', () => {
    const migrateIdx = entry.indexOf('prisma migrate deploy');
    const execIdx = entry.indexOf('exec node dist/main.js');
    assert.ok(migrateIdx >= 0 && execIdx > migrateIdx);
  });

  it('documents Cloud Run readiness implication', () => {
    assert.match(entry, /Ready/i);
    assert.match(entry, /previous Ready revision/i);
  });
});
