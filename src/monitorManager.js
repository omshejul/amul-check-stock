const cron = require('node-cron');
const db = require('./db');
const { createCatalogHistory } = require('./catalogHistory');
const {
  AmulCatalogPool,
  DEFAULT_CATEGORIES,
  PincodeUnavailableError,
  extractProductAlias,
  findProduct,
  getInventoryQuantity,
  getProductImageUrl,
  isAvailableToPurchase,
  isTransientError,
  retryAfterSeconds
} = require('./amulCatalog');
const { isListedPincode } = require('./indiaPost');
const { sendNotification, verifyWhatsAppNumber } = require('./notification');
const { track, captureException } = require('./analytics');
const { trace, SpanStatusCode } = require('@opentelemetry/api');
const { log, recordError, safeError } = require('./observability');
const { catalogRuns, catalogDuration, catalogRequests, activeProducts, lastSuccessfulRun, errors, trackedProductsMissing } = require('./metrics');

const catalogPool = new AmulCatalogPool();
const tracer = trace.getTracer('amul-stock-checker-monitor');
let catalogTask = null;
let checkRunning = false;
const LOOKUP_RETRY_MS = 60 * 60 * 1000;
const nextLookupAt = new Map();
const substorePausedUntil = new Map();

class DeliveryPincodeError extends Error {
  constructor() {
    super('deliveryPincode must be a 6-digit Indian pincode');
    this.name = 'DeliveryPincodeError';
  }
}

// The request can never produce an alert. The message is shown to the user.
class SubscriptionInputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SubscriptionInputError';
  }
}

const insertProductStmt = db.prepare(`
  INSERT INTO products (url, delivery_pincode, interval_minutes)
  VALUES (@url, @delivery_pincode, 1)
  ON CONFLICT(url, delivery_pincode, interval_minutes) DO NOTHING
`);
const selectProductStmt = db.prepare(`
  SELECT * FROM products WHERE url = ? AND delivery_pincode = ? AND interval_minutes = 1
`);
const selectProductByIdStmt = db.prepare('SELECT * FROM products WHERE id = ?');
const insertSubscriptionStmt = db.prepare(`
  INSERT INTO subscriptions (product_id, email, phone_number, status, status_changed_at)
  VALUES (@product_id, @email, @phone_number, 'active', CURRENT_TIMESTAMP)
  ON CONFLICT(product_id, email) DO UPDATE SET
    phone_number = excluded.phone_number,
    delivery_attempts = 0, retry_after = 0,
    status = 'active',
    status_changed_at = CURRENT_TIMESTAMP
`);
const selectSubscriptionStmt = db.prepare('SELECT * FROM subscriptions WHERE product_id = ? AND email = ?');
const selectSubscriptionByIdStmt = db.prepare('SELECT * FROM subscriptions WHERE id = ?');
const updateSubscriptionStatusStmt = db.prepare(`
  UPDATE subscriptions SET status = @status, status_changed_at = CURRENT_TIMESTAMP,
    delivery_attempts = 0, retry_after = 0 WHERE id = @id
`);
const selectActiveSubscriptionsByProductStmt = db.prepare(`
  SELECT id, email, phone_number, delivery_attempts FROM subscriptions
  WHERE product_id = ? AND status = 'active' AND retry_after <= unixepoch()
`);
const retryMinutes = [2, 5, 15, 60, 360];
// Reserve before the HTTP request. A restart or a late response must not
// immediately retry a send or overwrite a deleted/reactivated subscription.
const claimDelivery = db.prepare(`
  UPDATE subscriptions SET delivery_attempts = delivery_attempts + 1, retry_after = unixepoch() + ?
  WHERE id = ? AND phone_number = ? AND status = 'active' AND retry_after <= unixepoch()
    AND delivery_attempts = ?
  RETURNING retry_after
`);
const finishDelivery = db.prepare(`
  UPDATE subscriptions SET status = 'expired', status_changed_at = CURRENT_TIMESTAMP,
    delivery_attempts = 0, retry_after = 0
  WHERE id = ? AND status = 'active' AND retry_after = ?
`);
const selectSubscriptionsByEmailStmt = db.prepare(`
  SELECT s.id, s.product_id, s.email, s.phone_number, s.created_at, s.status, s.status_changed_at,
         p.url, p.delivery_pincode, p.interval_minutes, p.product_name, p.image_url
  FROM subscriptions s
  JOIN products p ON s.product_id = p.id
  WHERE lower(s.email) = lower(?)
  ORDER BY s.created_at DESC
`);
const selectProductsWithActiveSubscriptionsStmt = db.prepare(`
  SELECT p.* FROM products p
  WHERE EXISTS (
    SELECT 1 FROM subscriptions s WHERE s.product_id = p.id AND s.status = 'active'
  )
`);
const updateProductCatalogStmt = db.prepare(`
  UPDATE products SET
    substore = @substore,
    amul_product_id = COALESCE(@amul_product_id, amul_product_id),
    product_name = COALESCE(@product_name, product_name),
    image_url = COALESCE(@image_url, image_url),
    categories = COALESCE(@categories, categories),
    last_stock_status = @last_stock_status,
    last_inventory_quantity = @last_inventory_quantity,
    last_checked_at = CURRENT_TIMESTAMP
  WHERE id = @id
`);
const updateProductSubstoreStmt = db.prepare('UPDATE products SET substore = ? WHERE id = ?');
const updateProductDetailsStmt = db.prepare(`
  UPDATE products SET
    substore = @substore,
    amul_product_id = COALESCE(@amul_product_id, amul_product_id),
    product_name = COALESCE(@product_name, product_name),
    image_url = COALESCE(@image_url, image_url),
    categories = COALESCE(@categories, categories)
  WHERE id = @id
`);

function catalogDetails(catalogProduct, fileBaseUrl) {
  const { categories } = catalogProduct;
  return {
    amul_product_id: catalogProduct.sku || catalogProduct._id || null,
    product_name: catalogProduct.name || null,
    image_url: getProductImageUrl(catalogProduct, fileBaseUrl),
    categories: Array.isArray(categories) && categories.length ? JSON.stringify(categories) : null
  };
}

function trackedCategories(products) {
  return [...new Set([...DEFAULT_CATEGORIES, ...products.flatMap((product) => JSON.parse(product.categories || '[]'))])];
}

// Products outside the fetched categories are looked up directly. Finding one stores
// its categories, so later catalogs include it. Unlisted products are retried hourly.
async function lookupMissingProduct(client, product, substore) {
  if (Date.now() < (nextLookupAt.get(product.id) || 0)) return null;
  try {
    const result = await client.lookupProduct(extractProductAlias(product.url));
    if (result.product) {
      nextLookupAt.delete(product.id);
      return result;
    }
    nextLookupAt.set(product.id, Date.now() + LOOKUP_RETRY_MS);
  } catch (error) {
    errors.inc({ operation: 'product_lookup' });
    recordError(error, 'product_lookup', { product_id: product.id, substore });
  }
  return null;
}

async function notifyAvailableSubscriptions(product, catalogProduct, notificationSender) {
  const subscriptions = selectActiveSubscriptionsByProductStmt.all(product.id);
  const productName = catalogProduct.name || product.product_name || 'Product';
  const imageUrl = product.image_url || getProductImageUrl(catalogProduct) || null;

  for (const subscription of subscriptions) {
    const delay = retryMinutes[Math.min(subscription.delivery_attempts, retryMinutes.length - 1)];
    const claim = claimDelivery.get(delay * 60, subscription.id, subscription.phone_number, subscription.delivery_attempts);
    if (!claim) continue;
    const message = `🎉 Stock Available! 🎉\n\nProduct: ${productName}\nPincode: ${product.delivery_pincode}\n\nStock status: IN STOCK\n\n${product.url}\n\nPlace your order soon!`;
    try {
      await notificationSender({
        phoneNumber: subscription.phone_number,
        message,
        imageUrl,
        productName,
        productUrl: product.url
      });
      if (!finishDelivery.run(subscription.id, claim.retry_after).changes) continue;
      log('info', 'stock_alert_sent', { product_id: product.id, subscription_id: subscription.id });
      track({
        distinctId: subscription.email,
        event: 'stock_available_notification_sent',
        properties: { productId: product.id, subscriptionId: subscription.id, substore: product.substore }
      });
      track({
        distinctId: subscription.email,
        event: 'subscription_expired',
        properties: { productId: product.id, subscriptionId: subscription.id, reason: 'stock_became_available' }
      });
    } catch (error) {
      errors.inc({ operation: 'stock_notification' });
      recordError(error, 'stock_notification', {
        product_id: product.id, subscription_id: subscription.id,
        attempt: subscription.delivery_attempts + 1, retry_after: claim.retry_after,
        gateway_status: error.statusCode || 0
      });
      captureException(error, subscription.email, {
        context: 'stock_notification', productId: product.id, subscriptionId: subscription.id
      });
      track({
        distinctId: subscription.email,
        event: 'stock_notification_failed',
        properties: { productId: product.id, subscriptionId: subscription.id, errorType: safeError(error).type }
      });
    }
  }
}

// A history failure must never prevent a stock alert or invalidate a shop session.
let saveHistory;
function recordCatalog(substore, payload) {
  try {
    saveHistory ??= createCatalogHistory(db);
    const skipped = saveHistory(substore, payload);
    if (skipped) log('warn', 'catalog_items_skipped', { substore, skipped });
  } catch (error) {
    errors.inc({ operation: 'catalog_history' });
    recordError(error, 'catalog_history', { substore });
  }
}

async function runCatalogCheck({ pool = catalogPool, notificationSender = sendNotification } = {}) {
  if (checkRunning) {
    log('warn', 'catalog_check_skipped', { reason: 'previous_run_active' });
    catalogRuns.inc({ status: 'skipped' });
    return { skipped: true, substores: 0, products: 0 };
  }

  checkRunning = true;
  const stopTimer = catalogDuration.startTimer();
  let runStatus = 'success';
  const products = selectProductsWithActiveSubscriptionsStmt.all();
  activeProducts.set(products.length);
  const groups = new Map();

  try {
    for (const product of products) {
      try {
        const client = await pool.getForPincode(product.delivery_pincode, product.substore);
        const substore = client.pincodeRecord.substore;
        if (product.substore !== substore) updateProductSubstoreStmt.run(substore, product.id);
        if (!groups.has(substore)) groups.set(substore, { client, products: [] });
        groups.get(substore).products.push(product);
      } catch (error) {
        if (error instanceof PincodeUnavailableError) {
          if (!error.cached) {
            log('warn', 'pincode_unavailable', {
              product_id: product.id,
              delivery_pincode: product.delivery_pincode,
              retry_minutes: 60
            });
          }
          continue;
        }
        runStatus = 'partial_failure';
        errors.inc({ operation: 'substore_resolution' });
        recordError(error, 'substore_resolution', { product_id: product.id });
        captureException(error, `product_${product.id}`, { context: 'substore_resolution', productId: product.id });
      }
    }

    // One slow substore must not delay alerts for the others.
    await Promise.all([...groups].map(async ([substore, group]) => {
      if (Date.now() < (substorePausedUntil.get(substore) || 0)) {
        runStatus = 'partial_failure';
        log('warn', 'catalog_check_paused', { substore, reason: 'retry_after' });
        return;
      }
      let fetched = false;
      try {
        const payload = await tracer.startActiveSpan('amul.catalog.fetch', {
          attributes: { 'amul.substore': substore }
        }, async (span) => {
          try {
            const result = await group.client.fetchCatalog(trackedCategories(group.products));
            catalogRequests.inc({ status: 'success' });
            return result;
          } catch (error) {
            catalogRequests.inc({ status: 'error' });
            span.recordException(safeError(error));
            span.setStatus({ code: SpanStatusCode.ERROR, message: safeError(error).message });
            throw error;
          } finally {
            span.end();
          }
        });
        const catalog = payload.data;
        if (catalog.length === 0) throw new Error('Amul product catalog was empty');
        fetched = true;
        recordCatalog(substore, payload);
        log('info', 'catalog_fetched', { substore, catalog_products: catalog.length, tracked_products: group.products.length });

        for (const product of group.products) {
          let catalogProduct = findProduct(catalog, { sku: product.amul_product_id, url: product.url });
          let { fileBaseUrl } = payload;
          if (!catalogProduct) {
            const found = await lookupMissingProduct(group.client, product, substore);
            trackedProductsMissing.inc({ substore, listed: found ? 'yes' : 'no' });
            log('warn', 'tracked_product_missing_from_catalog', { product_id: product.id, substore, listed: Boolean(found) });
            if (!found) continue;
            catalogProduct = found.product;
            fileBaseUrl = found.fileBaseUrl || fileBaseUrl;
          }

          const available = isAvailableToPurchase(catalogProduct);
          const status = available ? 'IN STOCK' : 'OUT OF STOCK';
          const previousStatus = product.last_stock_status;
          const details = catalogDetails(catalogProduct, fileBaseUrl);
          const imageUrl = details.image_url;

          updateProductCatalogStmt.run({
            id: product.id,
            substore,
            ...details,
            last_stock_status: status,
            last_inventory_quantity: getInventoryQuantity(catalogProduct)
          });

          if (previousStatus && previousStatus !== status) {
            track({
              distinctId: `product_${product.id}`,
              event: 'stock_status_changed',
              properties: { productId: product.id, previousStatus, newStatus: status, substore }
            });
          }
          track({
            distinctId: `product_${product.id}`,
            event: 'stock_check_completed',
            properties: { productId: product.id, stockStatus: status, isAvailable: available, substore }
          });

          if (available) {
            await notifyAvailableSubscriptions({ ...product, substore, image_url: imageUrl }, catalogProduct, notificationSender);
          }
        }
      } catch (error) {
        runStatus = 'partial_failure';
        if (!fetched) recordCatalog(substore, null);
        if (isTransientError(error)) {
          const pause = retryAfterSeconds(error);
          if (pause) substorePausedUntil.set(substore, Date.now() + pause * 1000);
        } else {
          pool.invalidate(substore);
        }
        errors.inc({ operation: 'catalog_check' });
        recordError(error, 'catalog_check', { substore });
        captureException(error, `substore_${substore}`, { context: 'catalog_check', substore });
      }
    }));

    track({
      distinctId: 'system',
      event: 'catalog_check_completed',
      properties: { substoreCount: groups.size, productCount: products.length }
    });
    if (runStatus === 'success') lastSuccessfulRun.setToCurrentTime();
    return { skipped: false, substores: groups.size, products: products.length };
  } finally {
    catalogRuns.inc({ status: runStatus });
    stopTimer({ status: runStatus });
    checkRunning = false;
  }
}

function initExistingMonitors() {
  if (catalogTask) return catalogTask;
  catalogTask = cron.schedule('* * * * *', () => runCatalogCheck(), {
    name: 'amul-catalog-check',
    timezone: 'Asia/Kolkata',
    noOverlap: true
  });
  const count = selectProductsWithActiveSubscriptionsStmt.all().length;
  activeProducts.set(count);
  log('info', 'catalog_monitor_started', { active_products: count, schedule: 'one_request_per_substore_per_minute' });
  track({ distinctId: 'system', event: 'monitors_initialized', properties: { monitorCount: count } });
  runCatalogCheck().catch((error) => {
    errors.inc({ operation: 'initial_catalog_check' });
    recordError(error, 'initial_catalog_check');
  });
  return catalogTask;
}

// Rejects links and pincodes that can never alert. If Amul itself is unreachable the
// subscription is still accepted, and the next check fills in the details.
async function resolveProduct(alias, pincode, pool) {
  let result;
  let substore;
  try {
    const client = await pool.getForPincode(pincode);
    substore = client.pincodeRecord.substore;
    result = await client.lookupProduct(alias);
  } catch (error) {
    if (error instanceof PincodeUnavailableError) {
      throw new SubscriptionInputError(isListedPincode(pincode)
        ? `Amul doesn't deliver to pincode ${pincode} yet. Try a different pincode.`
        : `We couldn't find pincode ${pincode}. Check the number and try again.`);
    }
    if (substore && !isTransientError(error)) pool.invalidate(substore);
    errors.inc({ operation: 'subscription_lookup' });
    recordError(error, 'subscription_lookup');
    return null;
  }
  if (!result.product) {
    throw new SubscriptionInputError('We could not find this product on Amul for your pincode. Open the product on shop.amul.com and copy its link again.');
  }
  return { substore, ...catalogDetails(result.product, result.fileBaseUrl) };
}

// Amul decides whether a pincode is served. India Post's list only explains a "no".
async function checkPincode(pincode, pool = catalogPool) {
  if (!/^\d{6}$/.test(pincode)) throw new DeliveryPincodeError();
  const served = await pool.isServed(pincode);
  return { served, valid: served || isListedPincode(pincode) };
}

async function addSubscription({ productUrl, deliveryPincode, phoneNumber, email, pool = catalogPool }) {
  if (!productUrl || !deliveryPincode || !phoneNumber || !email) {
    throw new Error('productUrl, deliveryPincode, phoneNumber, and email are required');
  }
  deliveryPincode = String(deliveryPincode).trim();
  if (!/^\d{6}$/.test(deliveryPincode)) throw new DeliveryPincodeError();
  const url = new URL(productUrl);
  if (url.hostname !== 'shop.amul.com' || !url.pathname.toLowerCase().includes('/product/')) {
    throw new Error('productUrl must be an Amul product URL');
  }

  const details = await resolveProduct(extractProductAlias(productUrl), deliveryPincode, pool);
  phoneNumber = await verifyWhatsAppNumber(phoneNumber);
  const existingProduct = selectProductStmt.get(productUrl, deliveryPincode);
  const existingSubscription = existingProduct ? selectSubscriptionStmt.get(existingProduct.id, email) : null;
  const transaction = db.transaction(() => {
    insertProductStmt.run({ url: productUrl, delivery_pincode: deliveryPincode });
    let product = selectProductStmt.get(productUrl, deliveryPincode);
    if (details) {
      updateProductDetailsStmt.run({ id: product.id, ...details });
      product = selectProductStmt.get(productUrl, deliveryPincode);
    }
    insertSubscriptionStmt.run({ product_id: product.id, email, phone_number: phoneNumber });
    return { product, subscription: selectSubscriptionStmt.get(product.id, email) };
  });
  const { product, subscription } = transaction();

  track({
    distinctId: email,
    event: existingProduct ? 'product_reused' : 'product_created',
    properties: { productId: product.id, productUrl, deliveryPincode, intervalMinutes: 1 }
  });
  if (existingSubscription && existingSubscription.status !== 'active') {
    track({
      distinctId: email,
      event: 'subscription_reactivated',
      properties: { subscriptionId: subscription.id, productId: product.id, previousStatus: existingSubscription.status }
    });
  }

  const productName = product.product_name || 'Product';
  try {
    await sendNotification({
      phoneNumber: subscription.phone_number,
      message: `✅ Subscription active!\n\nProduct: ${productName}\nPincode: ${product.delivery_pincode}\nFrequency: every minute\n\n${product.url}\n\nYou'll receive an alert as soon as stock is available.\n\nManage your alerts at https://amulstock.com`,
      imageUrl: product.image_url || null,
      productName,
      productUrl: product.url
    });
    track({ distinctId: email, event: 'confirmation_notification_sent', properties: { subscriptionId: subscription.id, productId: product.id } });
  } catch (error) {
    errors.inc({ operation: 'confirmation_notification' });
    recordError(error, 'confirmation_notification', { product_id: product.id, subscription_id: subscription.id });
    captureException(error, email, { context: 'confirmation_notification', subscriptionId: subscription.id, productId: product.id });
  }

  return {
    productId: product.id,
    subscriptionId: subscription.id,
    status: subscription.status,
    statusChangedAt: subscription.status_changed_at,
    productName: product.product_name,
    imageUrl: product.image_url,
    productUrl: product.url,
    deliveryPincode: product.delivery_pincode
  };
}

function deleteSubscription(subscriptionId) {
  const subscription = selectSubscriptionByIdStmt.get(subscriptionId);
  if (!subscription || subscription.status === 'deleted') return { removed: false };
  updateSubscriptionStatusStmt.run({ id: subscriptionId, status: 'deleted' });
  const updated = selectSubscriptionByIdStmt.get(subscriptionId);
  return { removed: true, email: subscription.email, status: updated.status, statusChangedAt: updated.status_changed_at };
}

function getSubscriptionsByEmail(email) {
  if (!email) throw new Error('email is required');
  return selectSubscriptionsByEmailStmt.all(email);
}

module.exports = {
  DeliveryPincodeError,
  SubscriptionInputError,
  initExistingMonitors,
  runCatalogCheck,
  addSubscription,
  checkPincode,
  deleteSubscription,
  getSubscriptionsByEmail
};
