const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { createCatalogHistory } = require('../src/catalogHistory');

function setup(t) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const save = createCatalogHistory(db);
  const ranges = () => db.prepare(`SELECT substore, item_key, samples, quantity, available, previous_available
    FROM inventory_ranges JOIN catalog_polls ON first_poll = catalog_polls.id ORDER BY inventory_ranges.id`).all();
  return { db, save, ranges };
}

const milk = { _id: '13', sku: 'A', alias: 'milk', name: 'Milk', available: 0, inventory_quantity: '0' };
const back = { ...milk, available: 1, inventory_quantity: '7', inventory_low_stock_quantity: 1 };

test('persists raw counts, coalesces unchanged samples across restarts and isolates stores', t => {
  const { db, save, ranges } = setup(t);
  save('one', { data: [milk] }, 60);
  save('two', { data: [back] }, 70);
  createCatalogHistory(db)('one', { data: [milk] }, 120);
  save('one', { data: [back] }, 180);
  save('one', { data: [{ ...back, inventory_quantity: 1 }] }, 240);
  assert.deepEqual(ranges().map(row => Object.values(row)), [
    ['one', 'id:13', 2, 0, 0, null],
    ['two', 'id:13', 1, 7, 1, null],
    ['one', 'id:13', 1, 7, 1, 0],
    ['one', 'id:13', 1, 1, 0, 1]
  ]);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM catalog_polls').get().n, 5);
});

test('failed fetch, missing item, unknown reading, or missed poll prevent inferred transitions', t => {
  const { save, ranges } = setup(t);
  const cases = [null, { data: [{ sku: 'B', available: 1 }] }, { data: [{ _id: '13' }] },
    { data: [milk, milk] }, undefined];
  for (const [i, payload] of cases.entries()) {
    const store = String(i);
    save(store, { data: [milk] }, 0);
    if (payload !== undefined) save(store, payload, 60);
    save(store, { data: [back] }, 120);
    assert.equal(ranges().at(-1).previous_available, null);
  }
  assert.equal(ranges().find(r => r.item_key === 'sku:B').quantity, null);
});

test('rotates daily snapshots and rolls back a failed poll atomically', t => {
  const { db, save, ranges } = setup(t);
  save('one', { data: [milk] }, 86340);
  save('one', { data: [milk] }, 86400);
  assert.equal(ranges().length, 2);
  assert.equal(ranges()[1].previous_available, 0);
  db.exec("CREATE TRIGGER fail BEFORE INSERT ON inventory_ranges BEGIN SELECT RAISE(ABORT, 'disk error'); END");
  assert.throws(() => save('one', { data: [back] }, 86460), /disk error/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM catalog_polls').get().n, 2);
});

test('records incomplete catalogs, skips anonymous items and keeps aliases distinct', t => {
  const { db, save } = setup(t);
  assert.equal(save('one', { total: 8, data: [{}, { alias: 'a' }, milk] }, 100), 1);
  assert.deepEqual(db.prepare('SELECT returned, recorded, reported_total FROM catalog_polls').get(),
    { returned: 3, recorded: 2, reported_total: 8 });
});
