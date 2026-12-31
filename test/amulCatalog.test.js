const test = require('node:test');
const assert = require('node:assert/strict');
const {
  AmulCatalogPool,
  PincodeUnavailableError,
  extractProductAlias,
  findProduct,
  getInventoryQuantity,
  isAvailableToPurchase
} = require('../src/amulCatalog');

test('caches unsupported pincodes until the retry interval expires', async () => {
  let attempts = 0;
  let now = 1_000;
  const pool = new AmulCatalogPool({
    now: () => now,
    unavailableRetryMs: 60_000,
    clientFactory: () => ({
      async init(pincode) {
        attempts += 1;
        throw new PincodeUnavailableError(pincode);
      }
    })
  });

  await assert.rejects(pool.getForPincode('132013'), PincodeUnavailableError);
  await assert.rejects(pool.getForPincode('132013'), (error) => {
    assert.equal(error.cached, true);
    return true;
  });
  assert.equal(attempts, 1);

  now += 60_000;
  await assert.rejects(pool.getForPincode('132013'), PincodeUnavailableError);
  assert.equal(attempts, 2);
});

test('extracts and normalizes the product alias', () => {
  assert.equal(
    extractProductAlias('https://shop.amul.com/en/product/Amul%20Protein%20Shake/'),
    'amulproteinshake'
  );
});

test('finds a catalog product by SKU before URL alias', () => {
  const catalog = [
    { _id: 'one', sku: 'SKU-1', alias: 'first-product' },
    { _id: 'two', sku: 'SKU-2', alias: 'second-product' }
  ];
  assert.equal(findProduct(catalog, {
    sku: 'SKU-2',
    url: 'https://shop.amul.com/en/product/first-product'
  })._id, 'two');
});

test('applies Amul low-stock threshold to purchasable inventory', () => {
  const product = {
    available: 1,
    inventory_quantity: 6,
    inventory_low_stock_quantity: 2,
    inventory_allow_out_of_stock: '0'
  };
  assert.equal(getInventoryQuantity(product), 4);
  assert.equal(isAvailableToPurchase(product), true);

  product.inventory_quantity = 2;
  assert.equal(getInventoryQuantity(product), 0);
  assert.equal(isAvailableToPurchase(product), false);
});

test('honors products that allow out-of-stock purchases', () => {
  assert.equal(isAvailableToPurchase({
    available: 0,
    inventory_quantity: 0,
    inventory_low_stock_quantity: 0,
    inventory_allow_out_of_stock: '1'
  }), true);
});

test('reports whether Amul serves a pincode, caches it and never guesses', async () => {
  let searches = 0;
  let down = false;
  const pool = new AmulCatalogPool({
    clientFactory: () => ({
      tid: 'tid',
      async init(pincode) { this.pincodeRecord = { pincode, substore: 'pune-br' }; return this; },
      async searchPincode(pincode) {
        searches += 1;
        if (down) throw new Error('timeout');
        return pincode === '110001' ? [{ pincode, substore: 'delhi' }] : [];
      }
    })
  });
  assert.equal(await pool.isServed('411001'), true);
  for (let i = 0; i < 2; i += 1) {
    assert.equal(await pool.isServed('110001'), true);
    assert.equal(await pool.isServed('132013'), false);
  }
  assert.equal(searches, 2);
  await assert.rejects(pool.getForPincode('132013'), PincodeUnavailableError);
  down = true;
  await assert.rejects(pool.isServed('799001'), /timeout/);
  down = false;
  assert.equal(await pool.isServed('799001'), false);
});

test('reports an unserved pincode when no session exists yet', async () => {
  const pool = new AmulCatalogPool({
    clientFactory: () => ({ async init(pincode) { throw new PincodeUnavailableError(pincode); } })
  });
  assert.equal(await pool.isServed('132013'), false);
});
