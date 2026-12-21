import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, tx, inTransaction } from '../src/db.js';

// The same checks with and without DatabaseSync#isTransaction (Node 22.16+), so both code paths run on every Node version.
const withoutFlag = db => ({ exec: s => db.exec(s), prepare: s => db.prepare(s) });

for (const [label, wrap] of [['native flag', db => db], ['SQLite probe (Node < 22.16)', withoutFlag]]) {
  test(`inTransaction (${label}): false outside, true inside, no transaction left open`, () => {
    const raw = openDb(), db = wrap(raw);
    assert.equal(inTransaction(db), false);
    raw.exec('BEGIN IMMEDIATE');
    assert.equal(inTransaction(db), true);
    raw.exec('ROLLBACK');
    assert.equal(inTransaction(db), false);
    raw.exec('BEGIN IMMEDIATE'); raw.exec('ROLLBACK'); // the probe must not have left a transaction behind
  });

  test(`tx (${label}): nested call uses a savepoint; an inner failure undoes only the inner writes`, () => {
    const raw = openDb(), db = wrap(raw);
    raw.exec("INSERT INTO businesses(id,slug,name) VALUES(1,'a','A')");
    tx(db, () => {
      raw.exec("UPDATE businesses SET name='outer' WHERE id=1");
      assert.throws(() => tx(db, () => { raw.exec("UPDATE businesses SET name='inner' WHERE id=1"); throw new Error('boom'); }), /boom/);
      assert.equal(raw.prepare('SELECT name FROM businesses WHERE id=1').get().name, 'outer');
    });
    assert.equal(raw.prepare('SELECT name FROM businesses WHERE id=1').get().name, 'outer');
    assert.equal(inTransaction(db), false);
  });
}
