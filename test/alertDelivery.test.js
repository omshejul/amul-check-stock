const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const axios = require('axios');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amul-delivery-'));
process.env.STOCK_CHECKER_DB_PATH = path.join(dir, 'test.db');
process.env.NOTIFICATION_API_URL = 'https://gateway.invalid/message/sendText/testing';
process.env.NOTIFICATION_API_KEY = 'test';
process.env.API_KEY = 'test';

const db = require('../src/db');
const { runCatalogCheck, deleteSubscription } = require('../src/monitorManager');
const { sendNotification } = require('../src/notification');
const product = { alias: 'milk', available: 1, inventory_quantity: 5 };
const pool = {
  async getForPincode() {
    return { pincodeRecord: { substore: 'test' }, async fetchCatalog() { return { data: [product] }; } };
  },
  invalidate() { assert.fail('A delivery error is not a catalog error'); }
};
const read = id => db.prepare('SELECT * FROM subscriptions WHERE id=?').get(id);
test.beforeEach(() => {
  product.available = 1;
  db.exec(`DELETE FROM subscriptions; DELETE FROM products;
    INSERT INTO products(id,url,delivery_pincode) VALUES(1,'https://shop.amul.com/en/product/milk','560034');
    INSERT INTO subscriptions(id,product_id,email,phone_number)
      VALUES(1,1,'a@example.com','+911111111111'),(2,1,'b@example.com','+912222222222');`);
});
test.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test('gateway outage backs off only the failed recipient and retries only on fresh stock', async t => {
  const calls = [];
  let failed = true;
  t.mock.method(axios, 'post', async (url, body) => {
    calls.push(body.number);
    if (failed && body.number === read(1).phone_number) throw Object.assign(new Error('provider error'),{response:{status:500}});
    return { status: 201, data: { key: { id: 'accepted' }, status: 'PENDING' } };
  });
  await runCatalogCheck({pool});
  await runCatalogCheck({pool});
  assert.equal(calls.length, 2);
  assert.equal(read(1).status,'active');
  assert.equal(read(2).status,'expired');
  assert.equal(read(1).delivery_attempts,1);
  assert.ok(read(1).retry_after > Date.now()/1000);
  db.prepare('UPDATE subscriptions SET retry_after=0 WHERE id=1').run();
  failed=false;
  product.available=0;
  await runCatalogCheck({pool});
  assert.equal(calls.length,2);
  product.available=1;
  await runCatalogCheck({pool});
  await runCatalogCheck({pool});
  assert.equal(calls.length,3);
  assert.equal(read(1).status,'expired');
  assert.equal(read(1).delivery_attempts,0);
});

test('do not expire cancelled alerts when a response arrives late', async () => {
  await runCatalogCheck({pool, notificationSender: async ({phoneNumber}) => { if (phoneNumber === read(1).phone_number) deleteSubscription(1); }});
  assert.equal(read(1).status,'deleted');
});

test('ambiguous responses do not count as accepted and provider details never escape', async t => {
  let response;
  const options=[];
  t.mock.method(axios, 'post', async (_url,_body,opts) => {
    options.push(opts);
    if (response instanceof Error) throw response;
    return response;
  });
  for (response of [{status:200,data:'gateway error'}, {status:201,data:{}},
    {status:201,data:{key:{id:'abc'},status:'ERROR'}}, new Error('private response')]) {
    await assert.rejects(sendNotification({phoneNumber:read(1).phone_number, message:'test'}),
      e => e.name === 'NotificationError' && !e.message.includes('private'));
  }
  assert.ok(options.every(o=>o.timeout>0 && o.timeout<=30000 && o.maxRedirects===0));
});

test('delivery retry delays are persisted and capped, deletion clears the reservation', async () => {
  deleteSubscription(2);
  const observer = new (require('better-sqlite3'))(process.env.STOCK_CHECKER_DB_PATH, { readonly: true });
  try {
    for (const minutes of [2, 5, 15, 60, 360, 360]) {
      db.prepare('UPDATE subscriptions SET retry_after=0 WHERE id=1').run();
      await runCatalogCheck({ pool, notificationSender: async () => { throw new Error('offline'); } });
      const { seconds } = observer.prepare('SELECT retry_after - unixepoch() seconds FROM subscriptions WHERE id=1').get();
      assert.ok(seconds >= minutes * 60 - 2 && seconds <= minutes * 60);
    }
    deleteSubscription(1);
    assert.equal(read(1).retry_after, 0);
    assert.equal(read(1).delivery_attempts, 0);
  } finally {
    observer.close();
  }
});

test('a fresh subscription cannot be expired by a previous attempt', async () => {
  deleteSubscription(2);
  await runCatalogCheck({ pool, notificationSender: async () => {
    deleteSubscription(1);
    db.exec("UPDATE subscriptions SET status='active' WHERE id=1");
  } });
  assert.equal(read(1).status, 'active');
  assert.equal(read(1).retry_after, 0);
});
