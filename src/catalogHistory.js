const { isAvailableToPurchase } = require('./amulCatalog');

// One poll per fetched substore, independent of subscribers. A range refers to
// consecutive polls in that substore only. Failed polls have no product rows.
function createCatalogHistory(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS catalog_polls (
      id INTEGER PRIMARY KEY,
      substore TEXT NOT NULL,
      observed_at INTEGER NOT NULL,
      returned INTEGER NOT NULL,
      recorded INTEGER NOT NULL,
      reported_total INTEGER
    );
    CREATE INDEX IF NOT EXISTS catalog_poll_store ON catalog_polls(substore, id);

    CREATE TABLE IF NOT EXISTS catalog_items (
      item_key TEXT PRIMARY KEY,
      sku TEXT,
      name TEXT,
      alias TEXT
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS inventory_ranges (
      id INTEGER PRIMARY KEY,
      item_key TEXT NOT NULL REFERENCES catalog_items(item_key),
      first_poll INTEGER NOT NULL REFERENCES catalog_polls(id),
      last_poll INTEGER NOT NULL REFERENCES catalog_polls(id),
      samples INTEGER NOT NULL DEFAULT 1,
      quantity REAL,
      available INTEGER CHECK (available IN (0, 1)),
      previous_available INTEGER CHECK (previous_available IN (0, 1))
    );
    CREATE INDEX IF NOT EXISTS inventory_last ON inventory_ranges(last_poll);
    CREATE INDEX IF NOT EXISTS inventory_first ON inventory_ranges(first_poll);
  `);

  const latest = db.prepare('SELECT id, observed_at FROM catalog_polls WHERE substore = ? ORDER BY id DESC LIMIT 1');
  const read = db.prepare('SELECT id, item_key, quantity, available FROM inventory_ranges WHERE last_poll = ?');
  const poll = db.prepare(`INSERT INTO catalog_polls (substore, observed_at, returned, recorded, reported_total)
    VALUES (?, ?, ?, ?, ?)`);
  const item = db.prepare(`INSERT INTO catalog_items (item_key, sku, name, alias) VALUES (?, ?, ?, ?)
    ON CONFLICT(item_key) DO UPDATE SET sku=excluded.sku, name=excluded.name, alias=excluded.alias
    WHERE sku IS NOT excluded.sku OR name IS NOT excluded.name OR alias IS NOT excluded.alias`);
  const start = db.prepare(`INSERT INTO inventory_ranges
    (item_key, first_poll, last_poll, quantity, available, previous_available) VALUES (?, ?, ?, ?, ?, ?)`);
  const extend = db.prepare('UPDATE inventory_ranges SET last_poll = ?, samples = samples + 1 WHERE id = ?');

  return db.transaction((substore, payload, now = Math.floor(Date.now() / 1000)) => {
    const catalog = payload?.data || [];
    const unique = new Map();
    for (const product of catalog) {
      const key = product?._id ? 'id:' + product._id : product?.sku ? 'sku:' + product.sku :
        product?.alias ? 'alias:' + product.alias : null;
      // Ambiguous duplicates and missing IDs cannot establish continuity.
      if (key) unique.set(key, unique.has(key) ? null : product);
    }
    const entries = [...unique].filter(([, product]) => product);
    const prev = latest.get(substore);
    const adjacent = prev && now >= prev.observed_at && now - prev.observed_at <= 90 &&
      Math.floor(now / 60) - Math.floor(prev.observed_at / 60) <= 1;
    const prior = adjacent ? new Map(read.all(prev.id).map(row => [row.item_key, row])) : new Map();
    const sameDay = adjacent && Math.floor(now / 86400) === Math.floor(prev.observed_at / 86400);
    const id = poll.run(substore, now, catalog.length, entries.length, numeric(payload?.total)).lastInsertRowid;
    for (const [key, product] of entries) {
      item.run(key, product.sku ?? null, product.name ?? null, product.alias ?? null);
      const quantity = numeric(product.inventory_quantity);
      const allow = String(product.inventory_allow_out_of_stock || '0') !== '0';
      const known = allow || (numeric(product.available) !== null && quantity !== null);
      const available = known ? Number(isAvailableToPurchase(product)) : null;
      const old = prior.get(key);
      if (sameDay && old && old.quantity === quantity && old.available === available) {
        extend.run(id, old.id);
      } else {
        // Only an observed 0 -> 1 is a restock. NULL means no reliable predecessor.
        start.run(key, id, id, quantity, available, old?.available ?? null);
      }
    }
    return catalog.length - entries.length;
  });
}

function numeric(value) {
  if (value == null || value === '') return null;
  return Number.isFinite(Number(value)) ? Number(value) : null;
}

module.exports = { createCatalogHistory };
