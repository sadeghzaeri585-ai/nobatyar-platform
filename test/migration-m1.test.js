import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.js';
import { seedSalon } from '../src/seed.js';

const M1 = ['idempotency_keys', 'refunds', 'agent_events', 'approvals', 'api_keys', 'ai_usage'];

test('migration: a database from before M1 opens, gains the agent tables and keeps its data', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nby-m1-'));
  try {
    const path = join(dir, 'old.db');
    let db = openDb(path); seedSalon(db);
    for (const t of M1) db.exec(`DROP TABLE ${t}`); // the shape of a pre-M1 database
    db.close();
    db = openDb(path);
    const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name IN (${M1.map(() => '?').join(',')})`).all(...M1).map(r => r.name).sort();
    assert.deepEqual(tables, [...M1].sort());
    assert.equal(db.prepare("SELECT slug FROM businesses").get().slug, 'leila');
    db.close();
    openDb(path).close(); // idempotent re-open
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
