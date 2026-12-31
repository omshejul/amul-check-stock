const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const axios = require('axios');

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'amul-coverage-'));
Object.assign(process.env, {
  STOCK_CHECKER_DB_PATH: path.join(directory, 'test.db'),
  NOTIFICATION_API_URL: 'http://127.0.0.1:1/message/sendText/test',
  WHATSAPP_VERIFICATION_URL: 'http://127.0.0.1:1/chat/whatsappNumbers/test',
  NOTIFICATION_API_KEY: 'test',
  API_KEY: 'test'
});
const db = require('../src/db');
const { AmulCatalogClient, PincodeUnavailableError, extractProductAlias } = require('../src/amulCatalog');
const { CurlHttpError } = require('../src/curlRequest');
const { SubscriptionInputError, addSubscription, checkPincode, runCatalogCheck } = require('../src/monitorManager');

const khakhra = {
  _id: 'k', sku: 'K1', alias: 'khakhra', name: 'Khakhra', categories: ['tea-and-snacks'],
  available: 1, inventory_quantity: 9, inventory_low_stock_quantity: 1
};
const other = { _id: 'o', sku: 'O1', alias: 'other', name: 'Other', available: 0 };

test.after(() => { db.close(); fs.rmSync(directory, { recursive: true }); });
test.beforeEach(() => db.exec('DELETE FROM subscriptions; DELETE FROM products;'));

function track(alias) {
  const id = db.prepare('INSERT INTO products (url, delivery_pincode) VALUES (?, ?)')
    .run(`https://shop.amul.com/en/product/${alias}`, '577201').lastInsertRowid;
  db.prepare('INSERT INTO subscriptions (product_id,email,phone_number) VALUES (?,?,?)').run(id, 'a@example.com', '+911111111111');
  return id;
}
function poolFor(substore, client, invalidated = []) {
  return {
    async getForPincode() { return { pincodeRecord: { substore }, ...client }; },
    invalidate(name) { invalidated.push(name); }
  };
}
function clientWithPages(pages, total) {
  const client = new AmulCatalogClient();
  client.storeVersion = 6;
  client.tid = 'tid';
  client.pincodeRecord = { substore: 'karnataka' };
  const starts = [];
  client.request = async ({ url }) => {
    const start = Number(new URL(url).searchParams.get('start'));
    starts.push(start);
    return { body: JSON.stringify({ data: pages[start / 100] || [], paging: { total } }) };
  };
  return { client, starts };
}
const items = (from, count) => Array.from({ length: count }, (_, i) => ({ _id: `p${from + i}` }));

test('ignores tracking text in a shared product path', () => {
  assert.equal(extractProductAlias('https://shop.amul.com/en/product/milk-pack-of-32&sa=U&ved=2/x'), 'milk-pack-of-32');
  assert.throws(() => extractProductAlias('https://shop.amul.com/en/product/'));
});

test('pages past short pages to the reported total', async () => {
  const { client, starts } = clientWithPages([items(0, 99), items(100, 100), items(200, 30)], 230);
  assert.equal((await client.fetchCatalog()).data.length, 229);
  assert.deepEqual(starts, [0, 100, 200]);
});

test('uses one request when the catalog fits in one page', async () => {
  const { client, starts } = clientWithPages([items(0, 88)], 89);
  assert.equal((await client.fetchCatalog()).data.length, 88);
  assert.deepEqual(starts, [0]);
});

test('alerts for a product outside the default categories and then fetches its category', async () => {
  const id = track('khakhra');
  const requested = [];
  let lookups = 0;
  let sent = 0;
  const pool = poolFor('coverage', {
    async fetchCatalog(categories) {
      requested.push(categories);
      return { data: categories.includes('tea-and-snacks') ? [other, khakhra] : [other] };
    },
    async lookupProduct() { lookups += 1; return { product: khakhra }; }
  });
  await runCatalogCheck({ pool, notificationSender: async () => { sent += 1; } });
  assert.equal(sent, 1);
  assert.equal(db.prepare('SELECT categories FROM products WHERE id=?').get(id).categories, '["tea-and-snacks"]');

  db.prepare("UPDATE subscriptions SET status='active'").run();
  await runCatalogCheck({ pool, notificationSender: async () => { sent += 1; } });
  assert.equal(sent, 2);
  assert.equal(lookups, 1);
  assert.ok(!requested[0].includes('tea-and-snacks') && requested[0].includes('protein'));
  assert.ok(requested[1].includes('tea-and-snacks') && requested[1].includes('protein'));
});

test('does not repeat the lookup of an unlisted product every minute', async () => {
  track('gone');
  let lookups = 0;
  const pool = poolFor('unlisted', {
    async fetchCatalog() { return { data: [other] }; },
    async lookupProduct() { lookups += 1; return { product: null }; }
  });
  await runCatalogCheck({ pool });
  await runCatalogCheck({ pool });
  assert.equal(lookups, 1);
});

test('a failed lookup does not block other products or drop the session', async () => {
  track('gone');
  track('khakhra');
  const invalidated = [];
  let sent = 0;
  await runCatalogCheck({
    pool: poolFor('lookup-failure', {
      async fetchCatalog() { return { data: [khakhra] }; },
      async lookupProduct() { throw new CurlHttpError(500, '', 'https://shop.amul.com'); }
    }, invalidated),
    notificationSender: async () => { sent += 1; }
  });
  assert.equal(sent, 1);
  assert.deepEqual(invalidated, []);
});

const network = Object.assign(new Error('timeout'), { transient: true });
for (const [name, error, dropped] of [
  ['429', new CurlHttpError(429, '', 'u'), false], ['503', new CurlHttpError(503, '', 'u'), false],
  ['network', network, false], ['401', new CurlHttpError(401, '', 'u'), true], ['400', new CurlHttpError(400, '', 'u'), true]
]) {
  test(`${name} ${dropped ? 'drops' : 'keeps'} the session and retries next run`, async () => {
    track('khakhra');
    const invalidated = [];
    let fetches = 0;
    const pool = poolFor(`status-${name}`, { async fetchCatalog() { fetches += 1; throw error; } }, invalidated);
    await runCatalogCheck({ pool });
    await runCatalogCheck({ pool });
    assert.equal(fetches, 2);
    assert.equal(invalidated.length, dropped ? 2 : 0);
  });
}

test('honours Retry-After', async () => {
  track('khakhra');
  let fetches = 0;
  const pool = poolFor('limited', {
    async fetchCatalog() { fetches += 1; throw new CurlHttpError(429, '', 'u', { 'retry-after': ['120'] }); }
  });
  await runCatalogCheck({ pool });
  await runCatalogCheck({ pool });
  assert.equal(fetches, 1);
});

const input = {
  productUrl: 'https://shop.amul.com/en/product/khakhra', deliveryPincode: '577201',
  phoneNumber: '+919999999999', email: 'a@example.com'
};
const count = () => db.prepare('SELECT count(*) n FROM products').get().n;

test('rejects unknown products and unserved pincodes before contacting WhatsApp', async (t) => {
  t.mock.method(axios, 'post', () => assert.fail('Unexpected provider call'));
  await assert.rejects(addSubscription({ ...input, pool: poolFor('x', { async lookupProduct() { return { product: null }; } }) }), SubscriptionInputError);
  await assert.rejects(addSubscription({
    ...input, pool: { async getForPincode() { throw new PincodeUnavailableError('577201'); } }
  }), SubscriptionInputError);
  assert.equal(count(), 0);
});

test('stores product details on subscribe, and still accepts when Amul is unreachable', async (t) => {
  t.mock.method(axios, 'post', async (url) => url.includes('whatsappNumbers')
    ? { data: [{ number: '919999999999', exists: true }] }
    : { status: 201, data: { key: { id: 'x' } } });
  const saved = await addSubscription({ ...input, pool: poolFor('karnataka', { async lookupProduct() { return { product: khakhra }; } }) });
  assert.equal(saved.productName, 'Khakhra');
  assert.equal(db.prepare('SELECT categories FROM products').get().categories, '["tea-and-snacks"]');
  db.exec('DELETE FROM subscriptions; DELETE FROM products;');
  const offline = await addSubscription({ ...input, pool: { async getForPincode() { throw network; } } });
  assert.equal(offline.status, 'active');
});

test('a slow substore does not delay alerts in another', async () => {
  track('slow');
  db.prepare("UPDATE products SET delivery_pincode='110001'").run();
  track('khakhra');
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  const pool = {
    async getForPincode(pincode) {
      return pincode === '110001'
        ? { pincodeRecord: { substore: 'slow' }, async fetchCatalog() { await blocked; throw network; } }
        : { pincodeRecord: { substore: 'fast' }, async fetchCatalog() { return { data: [khakhra] }; } };
    },
    invalidate() { assert.fail('Unexpected invalidation'); }
  };

  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; release(); }, 1000);
  let released = false;
  await runCatalogCheck({ pool, notificationSender: async () => { released = true; clearTimeout(timer); release(); } });
  assert.ok(released && !timedOut);
});

test('tells a mistyped pincode from one Amul does not serve', async () => {
  const pool = {
    async isServed(pincode) { return ['411001', '143003'].includes(pincode); },
    async getForPincode(pincode) { throw new PincodeUnavailableError(pincode); }
  };
  assert.deepEqual(await checkPincode('411001', pool), { served: true, valid: true });
  assert.deepEqual(await checkPincode('744101', pool), { served: false, valid: true });
  assert.deepEqual(await checkPincode('132013', pool), { served: false, valid: false });
  // Served by Amul but absent from the India Post list: Amul wins.
  assert.deepEqual(await checkPincode('143003', pool), { served: true, valid: true });
  await assert.rejects(addSubscription({ ...input, deliveryPincode: '744101', pool }), /doesn't deliver to pincode 744101/);
  await assert.rejects(addSubscription({ ...input, deliveryPincode: '132013', pool }), /couldn't find pincode 132013/);
});
