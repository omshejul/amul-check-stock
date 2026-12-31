const { createHash } = require('node:crypto');
const { CookieJar, parse: parseCookie } = require('tough-cookie');
const { curlRequest, CurlHttpError } = require('./curlRequest');
const substores = require('./substores');

const SHOP_URL = 'https://shop.amul.com';
const STORE_ID = '62fa94df8c13af2e242eba16';
const DEFAULT_STORE_VERSION = 6;
const CATEGORIES = ['protein', 'chocolates', 'organic', 'ghee', 'milk'];
const PAGE_SIZE = 100;
const MAX_PAGES = 10;
const MAX_RETRY_AFTER_SECONDS = 3600;
const PRODUCT_FIELDS = [
  'name', 'brand', 'categories', 'collections', 'alias', 'sku', 'price', 'compare_price',
  'original_price', 'images', 'metafields', 'discounts', 'catalog_only', 'is_catalog',
  'seller', 'available', 'inventory_quantity', 'net_quantity', 'num_reviews', 'avg_rating',
  'inventory_low_stock_quantity', 'inventory_allow_out_of_stock', 'default_variant', 'variants', 'lp_seller_ids'
];
const DEFAULT_HEADERS = {
  accept: 'application/json, text/plain, */*',
  'accept-language': 'en-US,en;q=0.9',
  base_url: `${SHOP_URL}/en/browse/protein`,
  'cache-control': 'no-cache',
  frontend: '1',
  pragma: 'no-cache',
  referer: `${SHOP_URL}/en/browse/protein`,
  'sec-ch-ua': '"Google Chrome";v="147", "Chromium";v="147", "Not.A/Brand";v="8"',
  'sec-ch-ua-mobile': '?0',
  'sec-ch-ua-platform': '"Linux"',
  'sec-fetch-dest': 'empty',
  'sec-fetch-mode': 'cors',
  'sec-fetch-site': 'same-origin',
  'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36'
};

class PincodeUnavailableError extends Error {
  constructor(pincode, { cached = false } = {}) {
    super(`No Amul delivery area found for pincode ${pincode}`);
    this.name = 'PincodeUnavailableError';
    this.pincode = String(pincode);
    this.cached = cached;
  }
}

function parseJson(body, name) {
  try { return JSON.parse(body); } catch { throw new Error(`${name} returned invalid JSON`); }
}

function normalizeAlias(value = '') {
  return decodeURIComponent(String(value)).trim().toLowerCase().replace(/\s+/g, '');
}

function extractProductAlias(productUrl) {
  const pathname = new URL(productUrl).pathname;
  const marker = '/product/';
  const index = pathname.toLowerCase().indexOf(marker);
  if (index === -1) throw new Error('Product URL must be an Amul /product/ URL');
  // Shared links can carry tracking text in the path (e.g. "...-pack-of-32&sa=U&ved=...").
  // Amul aliases never contain "&" or ";", so everything from there on is noise.
  const segment = pathname.slice(index + marker.length).split('/')[0].split(/[&;]/)[0];
  if (!segment) throw new Error('Product URL must be an Amul /product/ URL');
  return normalizeAlias(segment);
}

// 429, 5xx and network failures say nothing about the session; keep it and try next minute.
function isTransientError(error) {
  if (error instanceof CurlHttpError) return error.status === 429 || error.status >= 500;
  return error?.transient === true;
}

function retryAfterSeconds(error) {
  const value = Number((error?.headers?.['retry-after'] || [])[0]);
  return Number.isFinite(value) && value > 0 ? Math.min(value, MAX_RETRY_AFTER_SECONDS) : 0;
}

function productKey(product) {
  return product?._id || product?.sku || product?.alias || null;
}

function getInventoryQuantity(product) {
  const quantity = Number(product.inventory_quantity || 0);
  const threshold = Number(product.inventory_low_stock_quantity || 0);
  if (threshold > quantity && String(product.inventory_allow_out_of_stock || '0') === '0') return 0;
  return Math.max(0, quantity - threshold);
}

function isAvailableToPurchase(product) {
  if (String(product.inventory_allow_out_of_stock || '0') !== '0') return true;
  return Number(product.available || 0) > 0 && getInventoryQuantity(product) > 0 &&
    Number(product.inventory_quantity || 0) >= Number(product.inventory_low_stock_quantity || 0);
}

function findProduct(catalog, { sku, url }) {
  if (sku) {
    const bySku = catalog.find((product) => product.sku === sku || product._id === sku);
    if (bySku) return bySku;
  }
  const alias = extractProductAlias(url);
  return catalog.find((product) => normalizeAlias(product.alias) === alias);
}

function getProductImageUrl(product, fileBaseUrl = '') {
  const image = product?.images?.[0]?.image;
  if (!image) return null;
  if (/^https?:\/\//i.test(image)) return image;
  if (fileBaseUrl) return `${fileBaseUrl.replace(/\/$/, '')}/${image.replace(/^\//, '')}`;
  return new URL(image, SHOP_URL).toString();
}

class AmulCatalogClient {
  constructor() {
    this.jar = new CookieJar();
    this.tid = null;
    this.pincodeRecord = null;
    this.storeVersion = 0;
  }

  async request(options) {
    const cookie = await this.jar.getCookieString(SHOP_URL);
    const response = await curlRequest({
      ...options,
      headers: { ...DEFAULT_HEADERS, ...options.headers, ...(cookie ? { cookie } : {}) }
    });
    const host = new URL(options.url).hostname;
    for (const cookieString of response.setCookies) {
      const parsed = parseCookie(cookieString, { loose: true });
      if (!parsed?.key) continue;
      parsed.domain = host;
      await this.jar.setCookie(parsed.toString(), options.url);
    }
    return response;
  }

  async init(pincode) {
    const cookieResponse = await this.request({ url: `${SHOP_URL}/en/browse/protein` });
    if (!cookieResponse.setCookies.length) throw new Error('No cookies received from Amul');

    const infoResponse = await this.request({ url: `${SHOP_URL}/user/info.js?_v=${Date.now()}` });
    const session = parseJson(infoResponse.body.replace(/^\s*session\s*=\s*/, ''), 'Amul session');
    if (!session.tid) throw new Error('No TID received from Amul session');
    this.tid = session.tid;

    const records = await this.searchPincode(pincode);
    if (!records.length) throw new PincodeUnavailableError(pincode);
    const record = records.find((item) => String(item.pincode) === String(pincode)) || records[0];
    if (!substores[record.substore]) throw new Error(`Unknown Amul substore alias: ${record.substore}`);
    await this.setPincode(record);
    return this;
  }

  tidHeader() {
    if (!this.tid) throw new Error('Amul session is not initialized');
    const timestamp = String(Date.now());
    const random = Math.floor(Math.random() * 1000);
    const hash = createHash('sha256').update(`${STORE_ID}:${timestamp}:${random}:${this.tid}`).digest('hex');
    return `${timestamp}:${random}:${hash}`;
  }

  async searchPincode(pincode) {
    const response = await this.request({
      url: `${SHOP_URL}/entity/pincode?limit=50&filters[0][field]=pincode&filters[0][value]=${encodeURIComponent(pincode)}&filters[0][operator]=regex&cf_cache=1h`,
      headers: { tid: this.tidHeader() }
    });
    return parseJson(response.body, 'Pincode search').records || [];
  }

  async setPincode(record) {
    await this.request({
      url: `${SHOP_URL}/entity/ms.settings/_/setPreferences`,
      method: 'PUT',
      headers: { 'content-type': 'application/json', tid: this.tidHeader() },
      body: { data: { store: record.substore } }
    });
    this.pincodeRecord = record;
  }

  async ensureStoreVersion() {
    if (this.storeVersion) return;
    try {
      const response = await this.request({ url: `${SHOP_URL}/ms/store/amul/auto/EN/storeinfo.js` });
      const match = response.body.match(/req\.query\.v\s*=\s*['"]?([^'";\s]+)['"]?/);
      const version = Number(match?.[1]);
      this.storeVersion = Number.isFinite(version) && version > 0 ? version : DEFAULT_STORE_VERSION;
    } catch {
      this.storeVersion = DEFAULT_STORE_VERSION;
    }
  }

  catalogUrl({ categories = CATEGORIES, start = 0, alias } = {}) {
    const params = new URLSearchParams();
    for (const field of PRODUCT_FIELDS) params.append(`fields[${field}]`, '1');
    if (alias) {
      params.append('filters[0][field]', 'alias');
      params.append('filters[0][value]', alias);
      params.append('filters[0][operator]', 'eq');
      params.append('limit', '2');
    } else {
      params.append('filters[0][field]', 'categories');
      categories.forEach((category, index) => params.append(`filters[0][value][${index}]`, category));
      params.append('filters[0][operator]', 'in');
      params.append('filters[0][original]', '1');
      params.append('facets', 'true');
      params.append('facetgroup', 'default_category_facet');
      params.append('limit', String(PAGE_SIZE));
    }
    params.append('total', '1');
    params.append('start', String(start));
    params.append('v', String(this.storeVersion || DEFAULT_STORE_VERSION));
    params.append('device_type', 'other');
    params.append('substore', substores[this.pincodeRecord.substore]);
    const query = params.toString().replace(/%5B/g, '[').replace(/%5D/g, ']');
    return `${SHOP_URL}/api/1/entity/ms.products?${query}`;
  }

  async getProducts(options) {
    await this.ensureStoreVersion();
    try {
      const response = await this.request({ url: this.catalogUrl(options), headers: { tid: this.tidHeader() } });
      const payload = parseJson(response.body, 'Product catalog');
      if (!Array.isArray(payload.data)) throw new Error('Product catalog did not contain a data array');
      return payload;
    } catch (error) {
      if (error instanceof CurlHttpError && [401, 403].includes(error.status)) this.tid = null;
      throw error;
    }
  }

  // Pages can come back shorter than the limit before the end, so advance by the
  // limit and stop at the reported total (or an empty page).
  async fetchCatalog(categories = CATEGORIES) {
    const first = await this.getProducts({ categories });
    const products = new Map();
    const add = (items) => items.forEach((item, index) => products.set(productKey(item) ?? `row:${products.size}:${index}`, item));
    add(first.data);
    const total = Number(first.paging?.total) || 0;
    for (let page = 1; page < MAX_PAGES && page * PAGE_SIZE < total; page += 1) {
      const next = await this.getProducts({ categories, start: page * PAGE_SIZE });
      if (!next.data.length) break;
      add(next.data);
    }
    return { ...first, data: [...products.values()] };
  }

  // One product by alias, in this session's substore. Null when Amul does not list it.
  async lookupProduct(alias) {
    const payload = await this.getProducts({ alias });
    const product = payload.data.find((item) => normalizeAlias(item.alias) === alias) || null;
    return { product, fileBaseUrl: payload.fileBaseUrl };
  }
}

class AmulCatalogPool {
  constructor({
    clientFactory = () => new AmulCatalogClient(),
    now = Date.now,
    unavailableRetryMs = 60 * 60 * 1000
  } = {}) {
    this.sessions = new Map();
    this.pincodeSubstores = new Map();
    this.unavailablePincodes = new Map();
    this.clientFactory = clientFactory;
    this.now = now;
    this.unavailableRetryMs = unavailableRetryMs;
  }

  async getForPincode(pincode, knownSubstore) {
    const key = String(pincode);
    const retryAt = this.unavailablePincodes.get(key);
    if (retryAt && this.now() < retryAt) {
      throw new PincodeUnavailableError(key, { cached: true });
    }
    if (retryAt) this.unavailablePincodes.delete(key);

    const cachedSubstore = knownSubstore || this.pincodeSubstores.get(key);
    if (cachedSubstore && this.sessions.has(cachedSubstore)) return this.sessions.get(cachedSubstore);
    let client;
    try {
      client = await this.clientFactory().init(pincode);
    } catch (error) {
      if (error instanceof PincodeUnavailableError) {
        this.unavailablePincodes.set(key, this.now() + this.unavailableRetryMs);
      }
      throw error;
    }
    const substore = client.pincodeRecord.substore;
    this.pincodeSubstores.set(key, substore);
    const existing = this.sessions.get(substore);
    if (existing) return existing;
    this.sessions.set(substore, client);
    return client;
  }

  // True or false only when Amul answered. Throws when it could not be asked.
  async isServed(pincode) {
    const key = String(pincode);
    if (this.pincodeSubstores.has(key)) return true;
    if (this.now() < (this.unavailablePincodes.get(key) || 0)) return false;
    const [client] = this.sessions.values();
    if (client?.tid) {
      const records = await client.searchPincode(key);
      const record = records.find((item) => String(item.pincode) === key);
      if (record) this.pincodeSubstores.set(key, record.substore);
      else this.unavailablePincodes.set(key, this.now() + this.unavailableRetryMs);
      return Boolean(record);
    }
    try {
      await this.getForPincode(key);
      return true;
    } catch (error) {
      if (error instanceof PincodeUnavailableError) return false;
      throw error;
    }
  }

  invalidate(substore) {
    this.sessions.delete(substore);
    for (const [pincode, cachedSubstore] of this.pincodeSubstores) {
      if (cachedSubstore === substore) this.pincodeSubstores.delete(pincode);
    }
  }
}

module.exports = {
  AmulCatalogClient,
  AmulCatalogPool,
  DEFAULT_CATEGORIES: CATEGORIES,
  PincodeUnavailableError,
  extractProductAlias,
  findProduct,
  getInventoryQuantity,
  getProductImageUrl,
  isAvailableToPurchase,
  isTransientError,
  normalizeAlias,
  retryAfterSeconds
};
