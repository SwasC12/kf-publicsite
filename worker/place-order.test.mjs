import worker from './index.js';
import crypto from 'node:crypto';

const { privateKey } = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true,
  ['sign', 'verify'],
);
const pkcs8 = await crypto.subtle.exportKey('pkcs8', privateKey);
const b64 = Buffer.from(pkcs8).toString('base64').match(/.{1,64}/g).join('\n');
const pem = '-----BEGIN PRIVATE KEY-----\n' + b64 + '\n-----END PRIVATE KEY-----\n';
const sa = JSON.stringify({ project_id: 'test-project', client_email: 'svc@test.iam.gserviceaccount.com', private_key: pem });

const products = {
  p1: { gender: { stringValue: 'Women' }, category: { stringValue: 'Floral' }, name: { stringValue: 'Olympea' }, price: { integerValue: '100' }, stockQty: { integerValue: '5' }, inStock: { booleanValue: true }, active: { booleanValue: true }, size: { stringValue: '50ml' }, tags: { arrayValue: { values: [{ stringValue: 'summer' }] } } },
  // A small bottle used as a free gift by a promotion.
  p4: { name: { stringValue: 'Mini Vial' }, price: { integerValue: '40' }, stockQty: { integerValue: '3' }, inStock: { booleanValue: true }, active: { booleanValue: true } },
  p2: { name: { stringValue: 'Chloe' }, price: { integerValue: '50' }, stockQty: { integerValue: '1' }, inStock: { booleanValue: true }, active: { booleanValue: true } },
  p3: {
    gender: { stringValue: 'Men' }, category: { stringValue: 'Oud' },
    name: { stringValue: 'Sized Scent' }, price: { integerValue: '100' }, inStock: { booleanValue: true }, active: { booleanValue: true },
    sizes: { mapValue: { fields: {
      size30: { mapValue: { fields: { size: { stringValue: '30ml' }, price: { integerValue: '100' }, stockQty: { integerValue: '5' }, inStock: { booleanValue: true } } } },
      size50: { mapValue: { fields: { size: { stringValue: '50ml' }, price: { integerValue: '150' }, stockQty: { integerValue: '2' }, inStock: { booleanValue: true } } } },
      size100: { mapValue: { fields: { size: { stringValue: '100ml' }, price: { integerValue: '250' }, stockQty: { integerValue: '1' }, inStock: { booleanValue: true } } } },
    } } },
  },
};
const settings = {
  deliveryFee: { integerValue: '60' },
  freeDeliveryThreshold: { integerValue: '500' },
  deliveryEnabled: { booleanValue: true },
  collectionEnabled: { booleanValue: true },
  bankAccountNumber: { stringValue: '123456789' },
  bankName: { stringValue: 'Test Bank' },
};
const discount = {
  active: { booleanValue: true }, type: { stringValue: 'percent' }, value: { integerValue: '10' },
  mechanic: { stringValue: 'order' }, usedCount: { integerValue: '0' },
};

let calls = [];
let queries = [];
let historyOrders = [];
const I = (n) => ({ integerValue: String(n) });
const B = (b) => ({ booleanValue: b });
const A = (xs) => ({ arrayValue: { values: xs.map((x) => ({ stringValue: x })) } });
const D = (extra) => Object.assign({ active: B(true), type: { stringValue: 'percent' }, value: I(0), mechanic: { stringValue: 'order' }, usedCount: I(0) }, extra);
const extraDiscounts = {
  LATER: D({ value: I(10), startsAt: I(Date.now() + 86400000 * 3) }),
  STARTED: D({ value: I(10), startsAt: I(Date.now() - 1000) }),
  FREESHIP: D({ type: { stringValue: 'fixed' }, value: I(0), freeDelivery: B(true), maxUses: I(50) }),
  B2G1: D({ mechanic: { stringValue: 'bundle' }, bundleQty: I(3), bundleReward: { stringValue: 'free' }, bundleFree: I(1) }),
  B3G1HALF: D({ mechanic: { stringValue: 'bundle' }, bundleQty: I(4), bundleReward: { stringValue: 'free' }, bundleFree: I(1), bundleFreePercent: I(50) }),
  ONLYP1: D({ mechanic: { stringValue: 'item' }, value: I(10), productIds: A(['p1']) }),
  WOMEN: D({ value: I(10), gender: { stringValue: 'women' } }),
  OUD: D({ value: I(10), category: { stringValue: 'oud' } }),
  FIFTY: D({ mechanic: { stringValue: 'item' }, type: { stringValue: 'fixed' }, value: I(20), sizeKeys: A(['size50']) }),
  TWOPLUS: D({ value: I(10), minQty: I(2) }),
  CAPPED: D({ value: I(50), maxDiscount: I(15) }),
  ONCE: D({ value: I(10), oncePerCustomer: B(true) }),
  FIRST: D({ value: I(10), firstOrderOnly: B(true) }),
  WEAK5: D({ type: { stringValue: 'fixed' }, value: I(5) }),
};

// ---- In-memory documents for the promotion collections and placed orders ----
// (products / settings / discounts stay fixed so every check starts the same.)
const STORED = ['orders', 'promotions', 'promoCodes', 'promoUsage', 'promoRedemptions'];
const store = new Map(); // 'collection/id' -> { fields, updateTime }
let tick = 0;
let commits = [];
let failCommits = 0;         // next N commits fail with ABORTED (contention)
let beforeCommit = null;     // runs once just before the next commit is applied
let storeOrdersInQueries = false;
function enc(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (typeof v === 'string') return { stringValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(enc) } };
  if (typeof v === 'object') return { mapValue: { fields: encFields(v) } };
  return { nullValue: null };
}
function encFields(o) { const f = {}; for (const k of Object.keys(o)) if (o[k] !== undefined) f[k] = enc(o[k]); return f; }
function dec(v) {
  if (!v) return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('booleanValue' in v) return v.booleanValue;
  if ('nullValue' in v) return null;
  if ('timestampValue' in v) return Date.parse(v.timestampValue);
  if (v.mapValue) return decFields(v.mapValue.fields || {});
  if (v.arrayValue) return (v.arrayValue.values || []).map(dec);
  return null;
}
function decFields(f) { const o = {}; for (const k of Object.keys(f || {})) o[k] = dec(f[k]); return o; }
const putDoc = (path, obj) => store.set(path, { fields: encFields(obj), updateTime: 'u' + (++tick) });
const getDoc = (path) => (store.has(path) ? decFields(store.get(path).fields) : null);
const docPath = (nameOrUrl) => decodeURIComponent(String(nameOrUrl).split('/documents/').pop().split('?')[0]);
const isStored = (path) => STORED.includes(path.split('/')[0]) && path.split('/').length === 2 && !/^orders\/ord_[a-z]+$/.test(path); // fixed fixture orders above
const getPath = (obj, path) => path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);

function applyCommit(body) {
  const writes = body.writes || [];
  for (const w of writes) {
    if (!w.update) continue;
    const path = docPath(w.update.name);
    if (!isStored(path)) continue;
    const cur = store.get(path);
    const cd = w.currentDocument;
    if (cd && ((cd.exists === false && cur) || (cd.exists === true && !cur) || (cd.updateTime && (!cur || cur.updateTime !== cd.updateTime)))) {
      return { code: 400, message: 'FAILED_PRECONDITION: ' + path, status: 'FAILED_PRECONDITION' };
    }
  }
  for (const w of writes) {
    if (!w.update) continue;
    const path = docPath(w.update.name);
    if (!isStored(path)) continue;
    const cur = store.get(path);
    let fields = w.updateMask ? { ...(cur ? cur.fields : {}) } : {};
    if (w.updateMask) {
      for (const fp of w.updateMask.fieldPaths) {
        if (w.update.fields[fp] !== undefined) fields[fp] = w.update.fields[fp]; else delete fields[fp];
      }
    } else fields = { ...w.update.fields };
    for (const t of w.updateTransforms || []) {
      if (t.increment) fields[t.fieldPath] = enc((Number(dec(fields[t.fieldPath])) || 0) + Number(dec(t.increment)));
    }
    store.set(path, { fields, updateTime: 'u' + (++tick) });
  }
  return null;
}
let lastCommit = null;
const emailCounters = new Map(); // 'counters/email-…#count' -> number
const sesCalls = () => calls.filter((c) => c.url.includes('.amazonaws.com/v2/email/outbound-emails'));
let patches = [];
let yocoStatus = 'completed';
const S = (v) => ({ stringValue: v });
const orderDocs = {
  ord_shipped: { id: S('ord_shipped'), reference: S('KF-SHIPD'), status: S('shipped'), total: { integerValue: '200' }, yocoCheckoutId: S('ch_1'), paymentMethod: S('yoco') },
  ord_expired: { id: S('ord_expired'), reference: S('KF-EXPRD'), status: S('cancelled'), cancelledReason: S('expired'), total: { integerValue: '200' }, yocoCheckoutId: S('ch_1'), paymentMethod: S('yoco'), customer: { mapValue: { fields: { name: S('Late Payer'), email: S('late@example.com') } } } },
  ord_admincx: { id: S('ord_admincx'), reference: S('KF-ADMCX'), status: S('cancelled'), cancelledReason: S('customer request'), total: { integerValue: '200' }, yocoCheckoutId: S('ch_1'), paymentMethod: S('yoco') },
};
globalThis.fetch = async function (input, opts) {
  const url = String(input);
  calls.push({ url, opts });
  const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });
  if (opts && opts.method === 'PATCH') {
    const body = JSON.parse(opts.body);
    patches.push({ url, body });
    const path = docPath(url);
    if (isStored(path)) {
      const mask = [...new URL(url).searchParams.getAll('updateMask.fieldPaths')];
      const cur = store.get(path);
      const fields = { ...(cur ? cur.fields : {}) };
      for (const fp of mask) { if (body.fields[fp] !== undefined) fields[fp] = body.fields[fp]; else delete fields[fp]; }
      store.set(path, { fields, updateTime: 'u' + (++tick) });
    }
    return json({});
  }
  if (url.includes('oauth2.googleapis.com/token')) return json({ access_token: 'tok', expires_in: 3600 });
  if (url.includes('/settings/store')) return json({ name: 'settings/store', updateTime: 't1', fields: settings });
  if (url.includes('/products/p1')) return json({ name: 'products/p1', updateTime: 't1', fields: products.p1 });
  if (url.includes('/products/p2')) return json({ name: 'products/p2', updateTime: 't1', fields: products.p2 });
  if (url.includes('/products/p3')) return json({ name: 'products/p3', updateTime: 't1', fields: products.p3 });
  if (url.includes('/products/p4')) return json({ name: 'products/p4', updateTime: 't1', fields: products.p4 });
  if (url.includes('/discounts/SAVE10')) return json({ name: 'discounts/SAVE10', updateTime: 't1', fields: discount });
  const dm = url.match(/\/discounts\/([A-Z0-9]+)/);
  if (dm && extraDiscounts[dm[1]]) return json({ name: 'discounts/' + dm[1], updateTime: 't1', fields: extraDiscounts[dm[1]] });
  if (url.includes('/discounts/')) return json({ error: { code: 404, message: 'not found', status: 'NOT_FOUND' } }, 404);
  if (url.includes('/orderStatus/')) return json({ error: { code: 404, message: 'not found', status: 'NOT_FOUND' } }, 404);
  if (url.includes('payments.yoco.com/api/checkouts/')) return json({ id: 'ch_1', status: yocoStatus });
  if (url.includes('payments.yoco.com/api/checkouts')) return json({ id: 'ch_1', redirectUrl: 'https://pay.yoco.com/c/ch_1' });
  if (url.includes(':runQuery')) {
    const q = JSON.parse(opts.body);
    queries.push(q);
    const ff = q.structuredQuery.where.fieldFilter;
    const coll = q.structuredQuery.from[0].collectionId;
    const want = dec(ff.value);
    const fromStore = (c) => [...store.entries()]
      .filter(([k]) => k.startsWith(c + '/'))
      .filter(([, d]) => getPath(decFields(d.fields), ff.field.fieldPath) === want)
      .map(([k, d]) => ({ document: { name: 'projects/test-project/databases/(default)/documents/' + k, fields: d.fields, updateTime: d.updateTime } }));
    if (coll === 'promotions') return json(fromStore('promotions'));
    if (coll !== 'orders') return json([]);
    const rows = historyOrders.filter((o) => (ff.field.fieldPath === 'uid' ? o.uid === want : o.email === want));
    return json(rows.map((o) => ({ document: { name: 'x/orders/' + o.id, fields: {
      id: S(o.id), status: S(o.status), discountCode: o.code ? S(o.code) : { nullValue: null },
      uid: o.uid ? S(o.uid) : { nullValue: null },
      customer: { mapValue: { fields: { email: S(o.email || '') } } },
      ...(o.promotions ? { promotions: enc(o.promotions) } : {}),
    } } })).concat(storeOrdersInQueries ? fromStore('orders') : []));
  }
  const od = url.match(/\/orders\/(ord_[a-z]+)/);
  if (od && orderDocs[od[1]]) return json({ name: 'orders/' + od[1], updateTime: 't1', fields: orderDocs[od[1]] });
  if (/\/documents\/[^:]+$/.test(url.split('?')[0])) {
    const path = docPath(url);
    if (isStored(path)) {
      const d = store.get(path);
      if (!d) return json({ error: { code: 404, message: 'not found', status: 'NOT_FOUND' } }, 404);
      return json({ name: 'projects/test-project/databases/(default)/documents/' + path, updateTime: d.updateTime, fields: d.fields });
    }
  }
  if (url.endsWith(':beginTransaction')) return json({ transaction: 'tx1' });
  if (url.endsWith(':commit')) {
    const body = JSON.parse(opts.body);
    // Email spend counters (counters/email-*): kept apart so order checks on lastCommit/commits are unaffected.
    if (body.writes && body.writes.length && body.writes.every((w) => w.update && docPath(w.update.name).startsWith('counters/'))) {
      return json({ writeResults: body.writes.map((w) => {
        const path = docPath(w.update.name);
        const vals = (w.updateTransforms || []).map((t) => {
          const next = (emailCounters.get(path + '#' + t.fieldPath) || 0) + Number(dec(t.increment));
          emailCounters.set(path + '#' + t.fieldPath, next);
          return enc(next);
        });
        return { transformResults: vals };
      }) });
    }
    lastCommit = body;
    commits.push(body);
    if (failCommits > 0) { failCommits--; return json({ error: { code: 409, message: 'Transaction aborted', status: 'ABORTED' } }, 409); }
    if (beforeCommit) { const f = beforeCommit; beforeCommit = null; f(); }
    const err = applyCommit(body);
    if (err) return json({ error: err }, 400);
    return json({ writeResults: [] });
  }
  if (url.includes('identitytoolkit.googleapis.com')) {
    const reqBody = String(opts && opts.body ? opts.body : '');
    if (reqBody.includes('good-token')) return json({ users: [{ localId: 'uid1', email: 'admin@example.com', emailVerified: true }] });
    // Customer tokens made by custAuth(): "cust|<uid>|<email>|<1 verified / 0 not>".
    const tok = String(JSON.parse(reqBody || '{}').idToken || '');
    if (tok.startsWith('cust|')) {
      const [, uid, email, verified] = tok.split('|');
      return json({ users: [{ localId: uid, email, emailVerified: verified === '1' }] });
    }
    return json({ error: { message: 'INVALID_ID_TOKEN' } }, 400);
  }
  if (url.includes('.amazonaws.com/v2/email/outbound-emails')) return json({ MessageId: 'email-1' });
  return json({ error: { code: 500, message: 'unexpected ' + url, status: 'INTERNAL' } }, 500);
};

const env = {
  AWS_ACCESS_KEY_ID: 'AKIDTEST',
  AWS_SECRET_ACCESS_KEY: 'secret-test',
  SES_REGION: 'eu-north-1',
  FIREBASE_SERVICE_ACCOUNT: sa,
  ADMIN_API_KEY: 'admin-secret',
  ADMIN_UID: 'uid1',
  FIREBASE_API_KEY: 'web-key',
  YOCO_SECRET_KEY: 'sk_test_x',
};

/** Authorization header for a signed-in customer (verified unless said otherwise). */
function custAuth(email, uid, verified = true) {
  return { Authorization: 'Bearer ' + ['cust', uid || 'u-' + String(email).toLowerCase(), email, verified ? '1' : '0'].join('|') };
}

function request(path, body, headers = {}) {
  return new Request('https://kauafragrances.co.za' + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

let failures = 0;
function check(label, cond, extra) {
  if (cond) { console.log('PASS', label); }
  else { failures++; console.log('FAIL', label, extra === undefined ? '' : JSON.stringify(extra)); }
}

// 1. Happy path: server ignores client prices and computes the real total.
calls = []; lastCommit = null;
let res = await worker.fetch(request('/api/place-order', {
  contact: { name: 'Test Buyer', email: 'buyer@example.com', phone: '0821234567' },
  delivery: { line1: '1 Main St', city: 'Cape Town', province: 'WC', postalCode: '8001', country: 'South Africa' },
  deliveryMethod: 'delivery',
  items: [{ productId: 'p1', qty: 2, price: 1 }],
  discountCode: 'save10',
  total: 1,
}, custAuth('buyer@example.com')), env);
let data = await res.json();
check('happy path status 200', res.status === 200, data);
check('server recomputes total 240', data.order && data.order.total === 240, data.order && data.order.total);
check('server recomputes item price 100', data.order && data.order.items[0].price === 100);
check('reference format', data.order && /^KF-[A-Z2-9]{5}$/.test(data.order.reference), data.order && data.order.reference);
check('stock write 5-2=3', !!lastCommit && lastCommit.writes.some((w) => w.update && w.update.fields && w.update.fields.stockQty && w.update.fields.stockQty.integerValue === '3'));
check('promo use reserved at placement', !!lastCommit && lastCommit.writes.some((w) => w.update && w.update.fields && w.update.fields.usedCount && w.update.fields.usedCount.integerValue === '1'));
check('card checkout redirect returned', data.redirectUrl === 'https://pay.yoco.com/c/ch_1', data.redirectUrl);
check('order is card (yoco)', data.order && data.order.paymentMethod === 'yoco');
check('stock reserved on order', data.order && data.order.stockReserved === true);
check('no emails before payment', sesCalls().length === 0);
check('writes omit HTTP prefix', !!lastCommit && lastCommit.writes.filter((w) => w.update && w.update.name).every((w) => !w.update.name.startsWith('http')));

// 1b. A sized product prices and decrements the selected size.
calls = []; lastCommit = null;
res = await worker.fetch(request('/api/place-order', {
  contact: { name: 'Test Buyer', email: 'buyer@example.com', phone: '0821234567' },
  delivery: { line1: '1 Main St', city: 'Cape Town' },
  deliveryMethod: 'delivery',
  items: [{ productId: 'p3', sizeKey: 'size50', qty: 2, price: 1 }],
}, custAuth('buyer@example.com')), env);
data = await res.json();
check('sized order 200', res.status === 200, data);
check('sized total 360', data.order && data.order.total === 360, data.order && data.order.total);
check('sized item price 150', data.order && data.order.items[0].price === 150);
check('sized item label 50ml', data.order && data.order.items[0].size === '50ml');
const sizeWrite = lastCommit && lastCommit.writes.find((w) => w.update && w.update.fields && w.update.fields.sizes);
check('size stock write 2-2=0', !!sizeWrite && sizeWrite.update.fields.sizes.mapValue.fields.size50.mapValue.fields.stockQty.integerValue === '0');
check('other size stock untouched', !!sizeWrite && sizeWrite.update.fields.sizes.mapValue.fields.size30.mapValue.fields.stockQty.integerValue === '5');

// 1c. Selecting a size with insufficient stock is rejected.
res = await worker.fetch(request('/api/place-order', {
  contact: { name: 'Test Buyer', email: 'buyer@example.com', phone: '0821234567' },
  delivery: { line1: '1 Main St', city: 'Cape Town' },
  deliveryMethod: 'delivery',
  items: [{ productId: 'p3', sizeKey: 'size100', qty: 2 }],
}, custAuth('buyer@example.com')), env);
data = await res.json();
check('size stock rejection 400', res.status === 400 && /Only 1/.test(data.error || ''), data);

// 2. Insufficient stock is rejected.
res = await worker.fetch(request('/api/place-order', {
  contact: { name: 'Test Buyer', email: 'buyer@example.com', phone: '0821234567' },
  delivery: { line1: '1 Main St', city: 'Cape Town' },
  deliveryMethod: 'delivery',
  items: [{ productId: 'p2', qty: 2 }],
}, custAuth('buyer@example.com')), env);
data = await res.json();
check('stock rejection 400', res.status === 400, data);
check('stock rejection message', /Only 1/.test(data.error || ''), data.error);

// 3. Invalid promo is rejected.
res = await worker.fetch(request('/api/place-order', {
  contact: { name: 'Test Buyer', email: 'buyer@example.com', phone: '0821234567' },
  delivery: { line1: '1 Main St', city: 'Cape Town' },
  deliveryMethod: 'delivery',
  items: [{ productId: 'p1', qty: 1 }],
  discountCode: 'NOPE',
}, custAuth('buyer@example.com')), env);
data = await res.json();
check('bad promo 400', res.status === 400 && /not valid/.test(data.error || ''), data);

// 4. Promo validation endpoint.
res = await worker.fetch(request('/api/validate-promo', { code: 'save10', items: [{ productId: 'p1', qty: 2 }] }), env);
data = await res.json();
check('promo endpoint returns discount', res.status === 200 && data.amount === 20, data);

// 5. Blocked origin.
res = await worker.fetch(request('/api/place-order', {}, { Origin: 'https://evil.example' }), env);
check('blocked origin 403', res.status === 403);

// 6. Email endpoint no longer accepts public order/status mail.
res = await worker.fetch(request('/api/send-email', { type: 'order', to: 'victim@example.com' }), env);
check('public order email blocked', res.status === 400);
res = await worker.fetch(request('/api/send-email', { type: 'status', to: 'victim@example.com', reference: 'KF-AAAAA' }), env);
check('public status email blocked', res.status === 403);
res = await worker.fetch(request('/api/send-email', { type: 'welcome', to: 'victim@example.com' }), env);
check('welcome requires auth', res.status === 401);

// 7. Admin app can send status/restock mail with its Firebase ID token.
const adminAuth = { Authorization: ['Bearer', 'good-token'].join(' ') };
res = await worker.fetch(request('/api/send-email', { type: 'status', to: 'buyer@example.com', reference: 'KF-AAAAA', status: 'paid', total: 100 }, adminAuth), env);
check('admin status email allowed', res.status === 200, await res.clone().json());
const badAuth = { Authorization: ['Bearer', 'bad-token'].join(' ') };
res = await worker.fetch(request('/api/send-email', { type: 'restock', to: 'buyer@example.com', productName: 'Olympea' }, badAuth), env);
check('restock rejects non-admin token', res.status === 403, await res.clone().json());

// 8. Splitting one product across lines can't beat the stock check (p2 has 1 left).
res = await worker.fetch(request('/api/place-order', {
  contact: { name: 'Test Buyer', email: 'split@example.com', phone: '0821234567' },
  delivery: { line1: '1 Main St', city: 'Cape Town' },
  deliveryMethod: 'delivery', paymentMethod: 'eft',
  items: [{ productId: 'p2', qty: 1 }, { productId: 'p2', qty: 1 }],
}, { ...custAuth('split@example.com'), 'CF-Connecting-IP': '10.9.9.9' }), env);
data = await res.json();
check('split lines rejected 400', res.status === 400 && /Only 1/.test(data.error || ''), data);

// 9. The promo check no longer leaks usage counters.
res = await worker.fetch(request('/api/validate-promo', { code: 'save10', items: [{ productId: 'p1', qty: 1 }] }), env);
data = await res.json();
check('promo response hides usedCount', res.status === 200 && data.discount && !('usedCount' in data.discount), data.discount);

// 10. confirm-payment can't drag a shipped order back to "paid".
calls = []; lastCommit = null; patches = [];
res = await worker.fetch(request('/api/confirm-payment', { orderId: 'ord_shipped' }), env);
data = await res.json();
check('shipped order stays shipped', data.status === 'shipped' && !lastCommit, data);
check('no payment email for shipped order', sesCalls().length === 0);

// 11. A late payment on an expired checkout revives the order.
calls = []; lastCommit = null; patches = []; emailCounters.clear();
res = await worker.fetch(request('/api/confirm-payment', { orderId: 'ord_expired' }), env);
data = await res.json();
const revive = lastCommit && lastCommit.writes[0].update.fields;
check('expired + paid -> paid', data.status === 'paid' && revive && revive.status.stringValue === 'paid', data);
check('revived order flagged', !!revive && revive.revivedAfterExpiry && revive.revivedAfterExpiry.booleanValue === true);
{
  const receipt = sesCalls().map((c) => JSON.parse(c.opts.body)).find((b) => b.Destination.ToAddresses[0] === 'late@example.com');
  check('receipt sent through Amazon SES (eu-north-1, signed)', !!receipt && sesCalls()[0].url === 'https://email.eu-north-1.amazonaws.com/v2/email/outbound-emails' &&
    /^AWS4-HMAC-SHA256 Credential=AKIDTEST\/\d{8}\/eu-north-1\/ses\/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=[0-9a-f]{64}$/.test(sesCalls()[0].opts.headers.Authorization),
    sesCalls()[0] && sesCalls()[0].opts.headers);
  const dayKey = [...emailCounters.keys()].find((k) => k.startsWith('counters/email-day-'));
  check('every order email is counted by the spend guard', !!dayKey && emailCounters.get(dayKey) === sesCalls().length, [...emailCounters.entries()]);
}

// 12. Payment on an order the admin cancelled is flagged, not revived.
calls = []; lastCommit = null; patches = [];
res = await worker.fetch(request('/api/confirm-payment', { orderId: 'ord_admincx' }), env);
data = await res.json();
check('admin-cancelled stays cancelled', data.status === 'cancelled' && !lastCommit, data);
check('admin-cancelled payment flagged', patches.some((x) => x.url.includes('/orders/ord_admincx') && x.body.fields.paymentReceivedWhileCancelled), patches.map((x) => x.url));

// ---------- New discount options ----------
let ipN = 0;
const freshIp = () => ({ 'CF-Connecting-IP': '10.0.0.' + (++ipN) });
let mailN = 0;
async function order(code, items, extra = {}) {
  calls = []; lastCommit = null; queries = [];
  const contactEmail = extra.email || ('promo' + (++mailN) + '@example.com');
  const r = await worker.fetch(request('/api/place-order', {
    contact: { name: 'Test Buyer', email: contactEmail, phone: '0821234567' },
    delivery: { line1: '1 Main St', city: 'Cape Town' },
    deliveryMethod: extra.method || 'delivery',
    items, discountCode: code,
  }, { ...freshIp(), ...custAuth(contactEmail), ...(extra.headers || {}) }), env);
  return { res: r, data: await r.json() };
}
async function promo(code, items, headers = {}) {
  const r = await worker.fetch(request('/api/validate-promo', { code, items }, { ...freshIp(), ...headers }), env);
  return { res: r, data: await r.json() };
}
const usedCountWritten = () => !!lastCommit && lastCommit.writes.some((w) => w.update && w.update.fields && w.update.fields.usedCount);
let o, v;

// 13. Start date.
v = await promo('later', [{ productId: 'p1', qty: 1 }]);
check('startsAt: promo not valid yet', v.res.status === 400 && /only valid from \d+ [A-Z][a-z]{2} \d{4}/.test(v.data.error || ''), v.data);
o = await order('LATER', [{ productId: 'p1', qty: 1 }]);
check('startsAt: order rejected before start', o.res.status === 400 && /only valid from/.test(o.data.error || ''), o.data);
o = await order('STARTED', [{ productId: 'p1', qty: 1 }]);
check('startsAt: valid once started (100-10+60=150)', o.res.status === 200 && o.data.order.total === 150, o.data);

// 14. Free delivery.
v = await promo('freeship', [{ productId: 'p1', qty: 1 }]);
check('free delivery: promo accepted with amount 0', v.res.status === 200 && v.data.amount === 0 && v.data.discount.freeDelivery === true, v.data);
check('free delivery: public discount hides maxUses/usedCount', v.res.status === 200 && !('maxUses' in v.data.discount) && !('usedCount' in v.data.discount), v.data.discount);
o = await order('FREESHIP', [{ productId: 'p1', qty: 1 }]);
check('free delivery: fee 0, total 100', o.res.status === 200 && o.data.order.deliveryFee === 0 && o.data.order.total === 100, o.data.order);
check('free delivery: waived fee recorded', o.data.order && o.data.order.deliveryDiscount === 60 && o.data.order.discountCode === 'FREESHIP', o.data.order);
check('free delivery: use counted', usedCountWritten() && o.data.order.discountCounted === true);
o = await order('FREESHIP', [{ productId: 'p1', qty: 1 }], { method: 'collection' });
check('free delivery on collection: nothing to waive, use not counted', o.res.status === 200 && o.data.order.total === 100 && !usedCountWritten() && !o.data.order.discountCode, o.data.order);

// 15. Buy X get Y.
o = await order('B2G1', [{ productId: 'p1', qty: 3 }]);
check('buy 2 get 1 free: 300-100+60=260', o.res.status === 200 && o.data.order.discountAmount === 100 && o.data.order.total === 260, o.data);
o = await order('B3G1HALF', [{ productId: 'p1', qty: 4 }]);
check('buy 3 get 1 half price: 50 off', o.res.status === 200 && o.data.order.discountAmount === 50, o.data);
v = await promo('b2g1', [{ productId: 'p1', qty: 2 }]);
check('buy 2 get 1: needs 3 items', v.res.status === 400 && /at least 3 items/.test(v.data.error || ''), v.data);

// 16. Targeting.
o = await order('ONLYP1', [{ productId: 'p1', qty: 1 }, { productId: 'p3', sizeKey: 'size30', qty: 1 }]);
check('products: only p1 discounted (10)', o.res.status === 200 && o.data.order.discountAmount === 10, o.data);
v = await promo('onlyp1', [{ productId: 'p3', sizeKey: 'size30', qty: 1 }]);
check('products: other items rejected', v.res.status === 400 && /isn't valid for the items/.test(v.data.error || ''), v.data);
o = await order('WOMEN', [{ productId: 'p1', qty: 1 }, { productId: 'p3', sizeKey: 'size30', qty: 1 }]);
check('gender: order % on women items only (10)', o.res.status === 200 && o.data.order.discountAmount === 10, o.data);
v = await promo('oud', [{ productId: 'p1', qty: 1 }, { productId: 'p3', sizeKey: 'size50', qty: 1 }]);
check('category: oud line only (15)', v.res.status === 200 && v.data.amount === 15 && v.data.products && v.data.products.p3.category === 'Oud', v.data);
o = await order('FIFTY', [{ productId: 'p3', sizeKey: 'size50', qty: 1 }, { productId: 'p3', sizeKey: 'size30', qty: 1 }]);
check('size: only the 50ml discounted (20)', o.res.status === 200 && o.data.order.discountAmount === 20, o.data);
v = await promo('fifty', [{ productId: 'p1', qty: 1 }]);
check('size: unsized 50ml product label matches', v.res.status === 200 && v.data.amount === 20, v.data);

// 17. Minimum quantity.
v = await promo('twoplus', [{ productId: 'p1', qty: 1 }]);
check('min qty: 1 item rejected', v.res.status === 400 && /at least 2 items/.test(v.data.error || ''), v.data);
v = await promo('twoplus', [{ productId: 'p1', qty: 2 }]);
check('min qty: 2 items ok', v.res.status === 200 && v.data.amount === 20, v.data);

// 18. Cap.
o = await order('CAPPED', [{ productId: 'p1', qty: 1 }]);
check('cap: 50% capped at R15', o.res.status === 200 && o.data.order.discountAmount === 15 && o.data.order.total === 145, o.data);

// 19. Once per customer.
historyOrders = [
  { id: 'h1', email: 'used@example.com', status: 'paid', code: 'ONCE' },
  { id: 'h2', email: 'cancelled@example.com', status: 'cancelled', code: 'ONCE' },
  { id: 'h3', uid: 'uid1', email: 'admin@example.com', status: 'delivered', code: 'SAVE10' },
  { id: 'h4', email: 'pendingonly@example.com', status: 'pending', code: '' },
];
v = await promo('once', [{ productId: 'p1', qty: 1 }]);
check('once: signed-out promo check asks to sign in', v.res.status === 400 && /sign in/i.test(v.data.error || ''), v.data);
v = await promo('once', [{ productId: 'p1', qty: 1 }], adminAuth);
check('once: signed-in customer who never used it is ok', v.res.status === 200 && v.data.amount === 10, v.data);
o = await order('ONCE', [{ productId: 'p1', qty: 1 }], { email: 'used@example.com' });
check('once: second use by email rejected', o.res.status === 400 && /already used/.test(o.data.error || ''), o.data);
{
  // Order history is read inside the transaction; the promotion list is deliberately
  // read outside it (so checkouts don't lock every active promotion).
  const hist = queries.filter((q) => q.structuredQuery.from[0].collectionId === 'orders');
  // The one read allowed outside the transaction is the 'open unpaid orders' guard at the start of placement.
  const outside = hist.filter((q) => !q.transaction);
  const inside = hist.filter((q) => q.transaction);
  check('once: history read inside the transaction', inside.length > 0 && inside.every((q) => q.transaction === 'tx1') && outside.length <= 1, hist.map((q) => q.transaction));
  check('placement: promotion list read without locking', queries.filter((q) => q.structuredQuery.from[0].collectionId === 'promotions').every((q) => !q.transaction));
}
o = await order('ONCE', [{ productId: 'p1', qty: 1 }], { email: 'USED@example.com' });
check('once: email match ignores case', o.res.status === 400 && /already used/.test(o.data.error || ''), o.data);
o = await order('ONCE', [{ productId: 'p1', qty: 1 }], { email: 'cancelled@example.com' });
check('once: a cancelled earlier use does not count', o.res.status === 200, o.data);
historyOrders.push({ id: 'h5', uid: 'uid1', email: 'other@example.com', status: 'pending', code: 'ONCE' });
o = await order('ONCE', [{ productId: 'p1', qty: 1 }], { email: 'fresh@example.com', headers: custAuth('fresh@example.com', 'uid1') });
check('once: matched by signed-in uid too', o.res.status === 400 && /already used/.test(o.data.error || ''), o.data);

// 20. First order only.
o = await order('FIRST', [{ productId: 'p1', qty: 1 }], { email: 'used@example.com' });
check('first order: customer with a paid order rejected', o.res.status === 400 && /first order/.test(o.data.error || ''), o.data);
o = await order('FIRST', [{ productId: 'p1', qty: 1 }], { email: 'pendingonly@example.com' });
check('first order: unpaid history only is ok', o.res.status === 200 && o.data.order.discountAmount === 10, o.data);
v = await promo('first', [{ productId: 'p1', qty: 1 }], adminAuth);
check('first order: signed-in customer with delivered order rejected', v.res.status === 400 && /first order/.test(v.data.error || ''), v.data);
historyOrders = [];

// 21. Old codes are unchanged (no new fields -> same result as before).
v = await promo('save10', [{ productId: 'p1', qty: 1 }, { productId: 'p3', sizeKey: 'size30', qty: 1 }]);
check('old code: 10% of whole cart', v.res.status === 200 && v.data.amount === 20, v.data);

// ---------- Promotion engine (automatic offers, new coupons, gifts, limits) ----------
store.clear(); commits = []; historyOrders = []; storeOrdersInQueries = true;
const promoDoc = (id, over) => putDoc('promotions/' + id, {
  name: id, method: 'automatic', channels: ['online', 'pos'], state: 'active', usedCount: 0,
  reward: { kind: 'percent', percent: 10, applyTo: 'qualifying' }, ...over,
});
async function quote(items, code, headers = {}, method = 'delivery') {
  const r = await worker.fetch(request('/api/quote', { items, code, deliveryMethod: method }, { ...freshIp(), ...headers }), env);
  return { res: r, data: await r.json() };
}
const storedOrder = (o) => getDoc('orders/' + o.data.order.id);
const redemptionsFor = (orderId) => [...store.keys()].filter((k) => k.startsWith('promoRedemptions/' + orderId + '__'));
let q;

// 22. Automatic promotion: no code needed (R15 off 2+ "summer" bottles).
promoDoc('auto15', { name: 'Summer R15', description: 'R15 off 2 summer scents', minQty: 2,
  targeting: { include: { tags: ['summer'] } }, reward: { kind: 'fixed', amount: 15, applyTo: 'qualifying' } });
q = await quote([{ productId: 'p1', qty: 1 }]);
check('quote: near-miss hint for automatic offer', q.res.status === 200 && q.data.applied === null && q.data.hints.some((h) => /Add 1 more/.test(h)), q.data);
q = await quote([{ productId: 'p1', qty: 2 }]);
check('quote: automatic offer applied without a code', q.res.status === 200 && q.data.applied && q.data.applied.name === 'Summer R15' && q.data.applied.method === 'automatic' && q.data.discount === 15 && q.data.total === 245, q.data);
check('quote: response shape', ['subtotal', 'deliveryFee', 'discount', 'total', 'applied', 'lineSavings', 'gifts', 'hints'].every((k) => k in q.data) &&
  q.data.subtotal === 200 && q.data.deliveryFee === 60 && q.data.lineSavings.length === 1 && q.data.lineSavings[0].productId === 'p1' && q.data.lineSavings[0].amount === 15 &&
  Array.isArray(q.data.applied.breakdown) && q.data.applied.description === 'R15 off 2 summer scents', q.data);
o = await order('', [{ productId: 'p1', qty: 2 }]);
check('order: automatic offer applied (200-15+60=245)', o.res.status === 200 && o.data.order.total === 245 && o.data.order.discountAmount === 15, o.data);
check('order: promotions[] recorded, no discountCode', o.data.order && o.data.order.promotions.length === 1 && o.data.order.promotions[0].id === 'auto15' && o.data.order.promotions[0].method === 'automatic' && !o.data.order.discountCode, o.data.order);
check('order: per-line saving on the item', o.data.order && o.data.order.items[0].discount === 15, o.data.order && o.data.order.items);
check('order: promotion usedCount + redemption + usage written', getDoc('promotions/auto15').usedCount === 1 && redemptionsFor(o.data.order.id).length === 1 &&
  getDoc('promoUsage/auto15__uid:u-' + o.data.order.customer.email.toLowerCase()).count === 1, [getDoc('promotions/auto15'), redemptionsFor(o.data.order.id)]);
check('order: promotionCounted + discountCounted set', o.data.order.promotionCounted === true && o.data.order.discountCounted === true);

// 23. One discount per sale: the best single offer wins.
q = await quote([{ productId: 'p1', qty: 2 }], 'save10');
check('best wins: stronger code beats automatic (20 > 15)', q.data.applied && q.data.applied.code === 'SAVE10' && q.data.discount === 20 && !q.data.codeError, q.data);
q = await quote([{ productId: 'p1', qty: 2 }], 'weak5');
check('best wins: weaker code refused with reason', q.data.applied && q.data.applied.name === 'Summer R15' && /better offer already applies/i.test(q.data.codeError || ''), q.data);
v = await promo('weak5', [{ productId: 'p1', qty: 2 }]);
check('validate-promo: weaker code refused', v.res.status === 400 && /better offer/i.test(v.data.error || ''), v.data);
o = await order('WEAK5', [{ productId: 'p1', qty: 2 }]);
check('order: weaker code -> better automatic offer, code not counted', o.res.status === 200 && o.data.order.discountAmount === 15 && !o.data.order.discountCode && !lastCommit.writes.some((w) => w.update && w.update.name.includes('discounts/')), o.data.order);
o = await order('SAVE10', [{ productId: 'p1', qty: 2 }]);
check('order: one discount only (code 20, not 20+15)', o.res.status === 200 && o.data.order.discountAmount === 20 && o.data.order.promotions.length === 1 && o.data.order.promotions[0].id === 'legacy:SAVE10' && o.data.order.discountCode === 'SAVE10', o.data.order);

// 24. New coupon through promoCodes, with a total use limit of 1.
promoDoc('newc', { name: 'Launch 25', method: 'coupon', code: 'NEWCODE', channels: ['online'], limits: { totalUses: 1 },
  reward: { kind: 'percent', percent: 25, applyTo: 'qualifying' } });
putDoc('promoCodes/NEWCODE', { promotionId: 'newc' });
q = await quote([{ productId: 'p1', qty: 2 }], 'newcode');
check('new coupon: quote applies it (25% of 200)', q.data.applied && q.data.applied.code === 'NEWCODE' && q.data.discount === 50, q.data);
v = await promo('newcode', [{ productId: 'p1', qty: 2 }]);
check('validate-promo: new coupon in the old response shape', v.res.status === 200 && v.data.amount === 50 && v.data.discount.code === 'NEWCODE' && v.data.discount.type === 'fixed' && v.data.discount.value === 50 && !!v.data.products.p1, v.data);
o = await order('NEWCODE', [{ productId: 'p1', qty: 2 }]);
check('new coupon: order 200-50+60=210', o.res.status === 200 && o.data.order.total === 210 && o.data.order.discountCode === 'NEWCODE' && o.data.order.promotions[0].id === 'newc', o.data);
check('new coupon: usedCount 1', getDoc('promotions/newc').usedCount === 1, getDoc('promotions/newc'));
o = await order('NEWCODE', [{ productId: 'p1', qty: 2 }]);
check('totalUses enforced at placement', o.res.status === 400 && /usage limit/.test(o.data.error || ''), o.data);
q = await quote([{ productId: 'p1', qty: 2 }], 'newcode');
check('totalUses: quote falls back to the automatic offer', q.data.applied && q.data.applied.name === 'Summer R15' && /usage limit/.test(q.data.codeError || ''), q.data);

// 25. POS-only promotion is refused online.
promoDoc('till', { name: 'Till only', method: 'coupon', code: 'TILL20', channels: ['pos'], reward: { kind: 'percent', percent: 20, applyTo: 'qualifying' } });
putDoc('promoCodes/TILL20', { promotionId: 'till' });
o = await order('TILL20', [{ productId: 'p1', qty: 1 }]);
check('POS-only promotion refused online', o.res.status === 400 && /isn't valid online/.test(o.data.error || ''), o.data);
q = await quote([{ productId: 'p1', qty: 1 }], 'till20');
check('POS-only: quote reports the code error', q.res.status === 200 && /isn't valid online/.test(q.data.codeError || '') && q.data.discount === 0, q.data);

// 26. Per-customer limit (by email and by signed-in uid).
promoDoc('pc1', { name: 'Once each', method: 'coupon', code: 'ONCENEW', channels: ['online'], limits: { perCustomer: 1 },
  reward: { kind: 'fixed', amount: 30, applyTo: 'qualifying' } });
putDoc('promoCodes/ONCENEW', { promotionId: 'pc1' });
o = await order('ONCENEW', [{ productId: 'p1', qty: 1 }], { email: 'pc@example.com' });
check('perCustomer: first use ok', o.res.status === 200 && o.data.order.discountAmount === 30, o.data);
o = await order('ONCENEW', [{ productId: 'p1', qty: 1 }], { email: 'PC@example.com' });
check('perCustomer: second use by email refused', o.res.status === 400 && /already used/.test(o.data.error || ''), o.data);
o = await order('ONCENEW', [{ productId: 'p1', qty: 1 }], { email: 'pcuid1@example.com', headers: custAuth('pcuid1@example.com', 'uid1') });
check('perCustomer: signed-in first use ok', o.res.status === 200, o.data);
check('perCustomer: usage keyed by uid', getDoc('promoUsage/pc1__uid:uid1') && getDoc('promoUsage/pc1__uid:uid1').count === 1, [...store.keys()].filter((k) => k.startsWith('promoUsage/pc1')));
o = await order('ONCENEW', [{ productId: 'p1', qty: 1 }], { email: 'pcuid2@example.com', headers: custAuth('pcuid2@example.com', 'uid1') });
check('perCustomer: second use by the same uid (new email) refused', o.res.status === 400 && /already used/.test(o.data.error || ''), o.data);
q = await quote([{ productId: 'p1', qty: 1 }], 'oncenew');
check('perCustomer: signed-out quote asks to sign in', /sign in/i.test(q.data.codeError || ''), q.data);
q = await quote([{ productId: 'p1', qty: 1 }], 'oncenew', adminAuth);
check('perCustomer: signed-in quote says already used', /already used/.test(q.data.codeError || ''), q.data);

// 27. Race: another checkout by the same customer commits first -> retry sees it and refuses.
promoDoc('pc2', { name: 'Once again', method: 'coupon', code: 'RACE', channels: ['online'], limits: { perCustomer: 1 },
  reward: { kind: 'fixed', amount: 10, applyTo: 'qualifying' } });
putDoc('promoCodes/RACE', { promotionId: 'pc2' });
beforeCommit = () => {
  putDoc('orders/rival', { id: 'rival', uid: 'u-racer@example.com', status: 'pending', customer: { email: 'racer@example.com' }, promotions: [{ id: 'pc2' }] });
  // Every online order is placed from a signed-in account, so usage is keyed by uid.
  putDoc('promoUsage/pc2__uid:u-racer@example.com', { promotionId: 'pc2', key: 'uid:u-racer@example.com', count: 1 });
};
o = await order('RACE', [{ productId: 'p1', qty: 1 }], { email: 'racer@example.com' });
check('race: concurrent per-customer use refused after retry', o.res.status === 400 && /already used/.test(o.data.error || ''), o.data);
check('race: no usedCount taken by the loser', (getDoc('promotions/pc2').usedCount || 0) === 0, getDoc('promotions/pc2'));

// 28. Legacy once-per-customer still works with new-style orders (promotions[] = legacy:ONCE).
o = await order('ONCE', [{ productId: 'p1', qty: 1 }], { email: 'legacyonce@example.com' });
check('legacy once: first use ok, recorded as legacy:ONCE', o.res.status === 200 && o.data.order.promotions[0].id === 'legacy:ONCE' && o.data.order.discountCode === 'ONCE', o.data);
o = await order('ONCE', [{ productId: 'p1', qty: 1 }], { email: 'legacyonce@example.com' });
check('legacy once: second use refused', o.res.status === 400 && /already used/.test(o.data.error || ''), o.data);
historyOrders = [{ id: 'hx', email: 'oldstyle@example.com', status: 'paid', promotions: [{ id: 'pc1' }] }];
o = await order('ONCENEW', [{ productId: 'p1', qty: 1 }], { email: 'oldstyle@example.com' });
check('perCustomer: history promotions[].id counts', o.res.status === 400 && /already used/.test(o.data.error || ''), o.data);
historyOrders = [];

// 29. Contention retry: the first commit aborts, the retry counts the promotion exactly once.
store.delete('promotions/auto15');
promoDoc('auto15', { name: 'Summer R15', minQty: 2, targeting: { include: { tags: ['summer'] } }, reward: { kind: 'fixed', amount: 15, applyTo: 'qualifying' } });
failCommits = 1;
o = await order('', [{ productId: 'p1', qty: 2 }]);
check('retry: order placed after an aborted commit', o.res.status === 200 && o.data.order.discountAmount === 15, o.data);
check('retry: promotion counted once, one redemption', getDoc('promotions/auto15').usedCount === 1 && redemptionsFor(o.data.order.id).length === 1, getDoc('promotions/auto15'));

// 30. Free gift: added as a R0 line, stock reserved, released on expiry, re-taken on late payment.
store.delete('promotions/auto15');
promoDoc('gift1', { name: 'Free mini', minSpend: 250, reward: { kind: 'none' },
  gifts: [{ productId: 'p4', name: 'Mini Vial', qty: 1, value: 40 }] });
q = await quote([{ productId: 'p3', sizeKey: 'size100', qty: 1 }]);
check('gift: quote lists the free gift', q.data.applied && q.data.applied.name === 'Free mini' && q.data.gifts.length === 1 && q.data.gifts[0].productId === 'p4' && q.data.total === 310, q.data);
q = await quote([{ productId: 'p3', sizeKey: 'size50', qty: 1 }]);
check('gift: hint when short of the spend', q.data.applied === null && q.data.hints.some((h) => /Spend R100 more/.test(h)), q.data);
o = await order('', [{ productId: 'p3', sizeKey: 'size100', qty: 1 }]);
const giftLine = o.data.order && o.data.order.items.find((i) => i.isGift);
check('gift: order has a R0 gift line', o.res.status === 200 && !!giftLine && giftLine.productId === 'p4' && giftLine.price === 0 && giftLine.qty === 1 && o.data.order.total === 310, o.data);
const giftStockWrite = lastCommit && lastCommit.writes.find((w) => w.update && w.update.name.endsWith('products/p4'));
check('gift: gift stock reserved (3-1=2)', !!giftStockWrite && giftStockWrite.update.fields.stockQty.integerValue === '2', giftStockWrite);
check('gift: promotion counted', getDoc('promotions/gift1').usedCount === 1 && redemptionsFor(o.data.order.id).length === 1);
// Expire it: the checkout is older than 30 minutes and Yoco says unpaid.
const giftOrderId = o.data.order.id;
const aged = store.get('orders/' + giftOrderId);
aged.fields.createdAt = enc(Date.now() - 3600000);
yocoStatus = 'created'; patches = []; commits = [];
let waited = null;
await worker.scheduled({}, env, { waitUntil: (p) => { waited = p; } });
await waited;
let saved = getDoc('orders/' + giftOrderId);
check('expiry: order cancelled, promotion released', saved.status === 'cancelled' && saved.promotionCounted === false && getDoc('promotions/gift1').usedCount === 0, saved);
check('expiry: usage + redemption released', getDoc('promoUsage/gift1__' + saved.promotionKey).count === 0 && getDoc(redemptionsFor(giftOrderId)[0]).released === true);
check('expiry: gift stock restored (transactionally)', commits.some((c) => c.writes.some((w) => w.update && w.update.name.endsWith('products/p4') && w.update.fields.stockQty && w.update.fields.stockQty.integerValue === '4')));
// Late payment revives it: the promotion use is taken again.
yocoStatus = 'completed'; patches = []; commits = [];
res = await worker.fetch(request('/api/confirm-payment', { orderId: giftOrderId }, freshIp()), env);
data = await res.json();
saved = getDoc('orders/' + giftOrderId);
check('late payment: order revived and paid', data.status === 'paid' && saved.status === 'paid' && saved.promotionCounted === true, data);
check('late payment: promotion re-taken', getDoc('promotions/gift1').usedCount === 1 && getDoc('promoUsage/gift1__' + saved.promotionKey).count === 1 && getDoc(redemptionsFor(giftOrderId)[0]).released === false);
check('late payment: gift stock re-taken (transactionally)', commits.some((c) => c.writes.some((w) => w.update && w.update.name.endsWith('products/p4') && w.update.fields.stockQty && w.update.fields.stockQty.integerValue === '2')));
// Gift out of stock: the promotion gives nothing, so it isn't applied.
products.p4.stockQty = { integerValue: '0' };
q = await quote([{ productId: 'p3', sizeKey: 'size100', qty: 1 }]);
check('gift: out of stock -> offer not applied', q.data.applied === null && q.data.gifts.length === 0, q.data);
products.p4.stockQty = { integerValue: '3' };

// 31. Legacy code released on payment failure and re-taken (old discounts bookkeeping still runs).
store.delete('promotions/gift1');
const yocoFetch = globalThis.fetch;
globalThis.fetch = async (input, opts) => (String(input).endsWith('payments.yoco.com/api/checkouts')
  ? new Response(JSON.stringify({ message: 'down' }), { status: 500 }) : yocoFetch(input, opts));
patches = [];
o = await order('SAVE10', [{ productId: 'p1', qty: 1 }]);
globalThis.fetch = yocoFetch;
check('payment unavailable: order released, legacy use given back', o.res.status === 502 &&
  patches.some((x) => x.url.includes('/discounts/SAVE10') && x.body.fields.usedCount.integerValue === '0'), patches.map((x) => x.url));

// 32. Accounts: online orders need a signed-in account with a verified email.
o = await order('', [{ productId: 'p1', qty: 1 }], { email: 'acct@example.com', headers: { Authorization: '' } });
check('auth: no token -> 401 "Please sign in"', o.res.status === 401 && /sign in/i.test(o.data.error || '') && !lastCommit, o.data);
o = await order('', [{ productId: 'p1', qty: 1 }], { email: 'acct@example.com', headers: badAuth });
check('auth: invalid token -> 401', o.res.status === 401 && !lastCommit, o.data);
o = await order('', [{ productId: 'p1', qty: 1 }], { email: 'acct@example.com', headers: custAuth('acct@example.com', null, false) });
check('auth: unverified email -> 403 "verify your email"', o.res.status === 403 && /verify your email/i.test(o.data.error || '') && !lastCommit, o.data);
o = await order('', [{ productId: 'p1', qty: 1 }], { email: 'someone-else@example.com', headers: custAuth('acct@example.com') });
check('auth: order email differs from account email -> 400', o.res.status === 400 && /match your account email/i.test(o.data.error || '') && !lastCommit, o.data);
o = await order('', [{ productId: 'p1', qty: 1 }], { email: 'ACCT@example.com', headers: custAuth('acct@example.com', 'acct-uid') });
check('auth: verified account (email case-insensitive) -> ok, uid recorded', o.res.status === 200 && o.data.order.uid === 'acct-uid' && !!o.data.redirectUrl, o.data);
q = await quote([{ productId: 'p1', qty: 1 }]);
check('auth: quote still works signed out', q.res.status === 200 && q.data.subtotal === 100, q.data);
v = await promo('save10', [{ productId: 'p1', qty: 1 }]);
check('auth: validate-promo still works signed out', v.res.status === 200 && v.data.amount === 10, v.data);

storeOrdersInQueries = false;
console.log(failures === 0 ? 'ALL TESTS PASSED' : failures + ' TEST(S) FAILED');
process.exit(failures === 0 ? 0 : 1);
