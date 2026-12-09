// Email templates + newsletters: run with `node worker/email.test.mjs`
// (also part of `npm run test:worker`). Firestore, Resend and Firebase Auth
// are mocked with an in-memory store.
import worker from './index.js';
import crypto from 'node:crypto';
import {
  renderEmail, defaultTemplate, sampleVars, normalizeTemplate, TEMPLATE_KEYS, inlineHtml,
} from '../shared/email/render.ts';

const { privateKey } = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true, ['sign', 'verify'],
);
const pkcs8 = await crypto.subtle.exportKey('pkcs8', privateKey);
const pem = '-----BEGIN PRIVATE KEY-----\n' + Buffer.from(pkcs8).toString('base64').match(/.{1,64}/g).join('\n') + '\n-----END PRIVATE KEY-----\n';
const sa = JSON.stringify({ project_id: 'test-project', client_email: 'svc@test.iam.gserviceaccount.com', private_key: pem });

// ---- tiny Firestore value codec ----
function enc(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (typeof v === 'string') return { stringValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(enc) } };
  return { mapValue: { fields: encFields(v) } };
}
function encFields(o) { const f = {}; for (const k of Object.keys(o)) if (o[k] !== undefined) f[k] = enc(o[k]); return f; }
function dec(v) {
  if (!v) return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('booleanValue' in v) return v.booleanValue;
  if ('nullValue' in v) return null;
  if (v.mapValue) return decFields(v.mapValue.fields || {});
  if (v.arrayValue) return (v.arrayValue.values || []).map(dec);
  return null;
}
function decFields(f) { const o = {}; for (const k of Object.keys(f || {})) o[k] = dec(f[k]); return o; }

const store = new Map(); // path -> { fields, updateTime }
let tick = 0;
const put = (path, obj) => store.set(path, { fields: encFields(obj), updateTime: 'u' + (++tick) });
const get = (path) => (store.has(path) ? decFields(store.get(path).fields) : null);
const docPath = (u) => decodeURIComponent(String(u).split('/documents/').pop().split('?')[0]);

let resend = [];   // { url, body }
let batchFail = 0; // next N batch calls fail
let patches = [];
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });

globalThis.fetch = async function (input, opts = {}) {
  const url = String(input);
  if (url.includes('oauth2.googleapis.com/token')) return json({ access_token: 'tok', expires_in: 3600 });
  if (url.includes('identitytoolkit.googleapis.com')) {
    const tok = JSON.parse(opts.body || '{}').idToken;
    if (tok === 'admin-token') return json({ users: [{ localId: 'admin1', email: 'owner@example.com' }] });
    if (tok === 'ann-token') return json({ users: [{ localId: 'c1', email: 'ann@example.com' }] });
    return json({ error: { message: 'INVALID_ID_TOKEN' } }, 400);
  }
  if (url.includes('api.resend.com')) {
    const body = JSON.parse(opts.body);
    if (url.endsWith('/batch') && batchFail > 0) { batchFail--; resend.push({ url, body, failed: true }); return json({ message: 'boom' }, 500); }
    resend.push({ url, body });
    return json({ id: 'e1' });
  }
  if (url.endsWith(':runQuery')) {
    const q = JSON.parse(opts.body).structuredQuery;
    const coll = q.from[0].collectionId;
    const ff = q.where.fieldFilter;
    let rows = [...store.entries()].filter(([k]) => k.startsWith(coll + '/'));
    // Customers: return EVERY customer, so the Worker's own consent check is what's tested.
    if (coll !== 'customers') rows = rows.filter(([, d]) => decFields(d.fields)[ff.field.fieldPath] === dec(ff.value));
    rows = rows.slice(q.offset || 0, (q.offset || 0) + (q.limit || 1000));
    return json(rows.map(([k, d]) => ({ document: { name: 'projects/test-project/databases/(default)/documents/' + k, fields: d.fields, updateTime: d.updateTime } })));
  }
  if (url.endsWith(':commit')) {
    const body = JSON.parse(opts.body);
    for (const w of body.writes) {
      const path = docPath(w.update.name);
      const cur = store.get(path);
      if (w.currentDocument && w.currentDocument.updateTime && (!cur || cur.updateTime !== w.currentDocument.updateTime)) {
        return json({ error: { code: 400, message: 'FAILED_PRECONDITION', status: 'FAILED_PRECONDITION' } }, 400);
      }
    }
    for (const w of body.writes) {
      const path = docPath(w.update.name);
      const fields = { ...(store.get(path) || { fields: {} }).fields };
      for (const fp of w.updateMask.fieldPaths) fields[fp] = w.update.fields[fp];
      store.set(path, { fields, updateTime: 'u' + (++tick) });
    }
    return json({});
  }
  if (url.includes('/documents/')) {
    const path = docPath(url);
    if (opts.method === 'PATCH') {
      const body = JSON.parse(opts.body);
      patches.push({ path, body: decFields(body.fields) });
      const mask = new URL(url).searchParams.getAll('updateMask.fieldPaths');
      const fields = { ...(store.get(path) || { fields: {} }).fields };
      for (const fp of mask) fields[fp] = body.fields[fp];
      store.set(path, { fields, updateTime: 'u' + (++tick) });
      return json({});
    }
    const d = store.get(path);
    if (!d) return json({ error: { code: 404, message: 'not found', status: 'NOT_FOUND' } }, 404);
    return json({ name: 'projects/test-project/databases/(default)/documents/' + path, updateTime: d.updateTime, fields: d.fields });
  }
  return json({ error: { message: 'unexpected ' + url } }, 500);
};

const env = {
  RESEND_API_KEY: 're_test', FIREBASE_SERVICE_ACCOUNT: sa, ADMIN_UID: 'admin1', FIREBASE_API_KEY: 'web-key',
  NEWSLETTER_SECRET: 'nl-secret-for-tests',
};

let failures = 0;
function check(name, ok, extra) {
  if (ok) console.log('ok   ' + name);
  else { failures++; console.log('FAIL ' + name, extra === undefined ? '' : JSON.stringify(extra).slice(0, 600)); }
}
let ip = 0;
async function call(path, body, headers = {}, method = 'POST', e = env) {
  const req = new Request('https://kauafragrances.co.za' + path, {
    method,
    headers: Object.assign({ 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.1.0.' + (++ip) }, headers),
    body: method === 'POST' ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
  });
  const res = await worker.fetch(req, e);
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { res, data, text };
}
const admin = { Authorization: 'Bearer admin-token' };

// ---------------------------------------------------------------- renderer
for (const key of TEMPLATE_KEYS) {
  const t = defaultTemplate(key);
  const r = renderEmail(t, sampleVars(key));
  check('default ' + key + ' renders (subject, html, text)', !!t && normalizeTemplate(t) !== null && r.subject.length > 3 &&
    /<table role="presentation"/.test(r.html) && r.text.length > 20 && !/\{\{/.test(r.html + r.subject + r.text), r.subject);
}
{
  const html = inlineHtml('Hi **{{customer.name}}** [shop]({{x}}) [bad](javascript:alert(1))', { customer: { name: '<b>&' }, x: 'https://a.example/?a=1&b=2' }, '#000');
  check('inline: bold, escaped var, safe link kept, javascript: link dropped',
    html.includes('<strong>&lt;b&gt;&amp;</strong>') && html.includes('href="https://a.example/?a=1&amp;b=2"') && !/javascript:/i.test(html), html);
  const t = { subject: 'S {{a}}', preheader: '', blocks: [{ id: 'x', type: 'button', label: 'Go', url: '{{evil}}' }, { id: 'y', type: 'image', src: 'data:image/png;base64,AAA' }] };
  const r = renderEmail(t, { a: '**{{b}}**', b: 'leak', evil: 'javascript:alert(1)' });
  check('values are never re-parsed; unsafe button/image urls dropped',
    r.subject === 'S **{{b}}**' && !/javascript:|data:image/i.test(r.html), r.subject);
  check('normalizeTemplate rejects junk', normalizeTemplate({ subject: '', blocks: [] }) === null &&
    normalizeTemplate({ subject: 'x', blocks: [{ type: 'script' }] }) === null && normalizeTemplate('x') === null);
}

// ---------------------------------------------------------------- fallback when absent
let r = await call('/api/send-email', {
  type: 'status', status: 'shipped', to: 'ann@example.com', name: 'Ann', reference: 'KF-AAAAA', total: 300,
  courier: 'Courier Guy', trackingNumber: 'TN1', trackingUrl: 'https://track.example/TN1',
}, admin);
let mail = resend.at(-1) && resend.at(-1).body;
check('no template: built-in status email is sent', r.res.status === 200 && mail && mail.subject === 'Your order KF-AAAAA is on its way' &&
  mail.html.includes('KAUĀ&nbsp;FRAGRANCES'), r.data);
check('built-in tracking link works (safeUrl fixed)', mail && mail.html.includes('href="https://track.example/TN1"'), mail && mail.html.slice(0, 200));

// ---------------------------------------------------------------- template used when present
put('emailTemplates/welcome', {
  subject: 'Hello {{customer.firstName}}!', preheader: 'Hi there',
  blocks: [{ id: 'h', type: 'heading', text: 'Custom welcome for {{customer.name}}' }, { id: 'b', type: 'button', label: 'Shop', url: '{{shop.url}}' }],
});
put('emailTemplates/_brand', { brand: { accent: '#123b70', tagline: 'Custom tagline' } });
resend = [];
r = await call('/api/send-email', { type: 'welcome', to: 'ann@example.com', name: 'Ann <script>alert(1)</script> Lee' }, { Authorization: 'Bearer ann-token' });
mail = resend.at(-1) && resend.at(-1).body;
check('saved template is used', r.res.status === 200 && mail && mail.subject === 'Hello Ann!' && mail.html.includes('Custom welcome for'), mail && mail.subject);
check('variables are escaped in the html', mail && mail.html.includes('Ann &lt;script&gt;alert(1)&lt;/script&gt; Lee') && !mail.html.includes('<script>'));
check('plain-text alternative sent', mail && typeof mail.text === 'string' && mail.text.includes('CUSTOM WELCOME FOR'), mail && mail.text);
check('shop brand applied', mail && mail.html.includes('#123b70') && mail.html.includes('Custom tagline'));

// invalid saved template -> fallback
put('emailTemplates/restock', { subject: '', blocks: 'nope' });
resend = [];
r = await call('/api/send-email', { type: 'restock', to: 'ann@example.com', productName: 'Oud <b>' }, admin);
mail = resend.at(-1) && resend.at(-1).body;
check('invalid template falls back to built-in', r.res.status === 200 && mail && mail.subject === 'Back in stock: Oud <b>' && mail.html.includes('Oud &lt;b&gt;'), mail && mail.subject);

// status template with order lookup (items from the stored order)
put('orders/o1', { reference: 'KF-BBBBB', total: 450, subtotal: 450, deliveryFee: 0, items: [{ name: 'Velvet Oud', size: '50ml', qty: 1, price: 450 }], customer: { name: 'Ann Lee', email: 'ann@example.com' } });
put('emailTemplates/status-paid', { subject: 'Paid {{order.reference}}', preheader: '', blocks: [{ id: 'i', type: 'items' }, { id: 't', type: 'totals', text: 'Total paid' }] });
resend = [];
r = await call('/api/send-email', { type: 'status', status: 'paid', to: 'ann@example.com', name: 'Ann', reference: 'KF-BBBBB', total: 450 }, admin);
mail = resend.at(-1) && resend.at(-1).body;
check('status template gets the stored order items', mail && mail.subject === 'Paid KF-BBBBB' && mail.html.includes('Velvet Oud') && mail.html.includes('R450'), mail && mail.subject);

// ---------------------------------------------------------------- test-send endpoint
resend = [];
r = await call('/api/email/test', { key: 'order-receipt', to: 'owner@example.com' });
check('test send needs admin', r.res.status === 403 && resend.length === 0, r.data);
r = await call('/api/email/test', { key: 'order-receipt', to: 'owner@example.com' }, admin);
mail = resend.at(-1) && resend.at(-1).body;
check('test send: default design with sample data', r.res.status === 200 && mail && mail.subject === '[Test] Payment received — order KF-7Q2MX' && mail.html.includes('Velvet Oud'), r.data);
r = await call('/api/email/test', { key: 'welcome', to: 'owner@example.com', template: { subject: 'Draft {{customer.firstName}}', preheader: '', blocks: [{ id: 'a', type: 'text', text: 'unsaved' }] }, sampleData: { customer: { firstName: 'Zoe' } } }, admin);
mail = resend.at(-1) && resend.at(-1).body;
check('test send: unsaved editor template + sample data', r.res.status === 200 && mail.subject === '[Test] Draft Zoe' && mail.html.includes('unsaved'), r.data);

// ---------------------------------------------------------------- newsletters
put('customers/c1', { name: 'Ann Lee', email: 'ann@example.com', newsletter: true });
put('customers/c2', { name: 'Bob', email: 'bob@example.com', newsletter: false });
put('customers/c3', { name: 'Cara', email: 'cara@example.com' });
put('customers/c4', { name: 'Dup', email: 'ANN@example.com', newsletter: true });
put('customers/c5', { name: 'Eve', email: 'eve@example.com', newsletter: true });
put('newsletters/n1', {
  subject: 'News for {{customer.firstName}}', preheader: 'New scents', status: 'draft',
  blocks: [{ id: 'h', type: 'heading', text: 'Hello {{customer.firstName}}' }, { id: 'p', type: 'products', products: [{ name: 'Velvet Oud', price: 'R450', imageUrl: 'https://img.example/v.png', url: 'https://kauafragrances.co.za/product/p1' }] }],
});

resend = [];
r = await call('/api/newsletter/send', { newsletterId: 'n1' }, admin, 'POST', Object.assign({}, env, { NEWSLETTER_SECRET: '' }));
check('newsletter: fails closed without NEWSLETTER_SECRET', r.res.status === 503 && resend.length === 0 && get('newsletters/n1').status === 'draft', r.data);
r = await call('/api/newsletter/send', { newsletterId: 'n1' });
check('newsletter: admin only', r.res.status === 403 && resend.length === 0, r.data);

r = await call('/api/newsletter/send', { newsletterId: 'n1' }, admin);
const batch = resend.filter((x) => x.url.endsWith('/emails/batch'));
const sentTo = batch.flatMap((b) => b.body.map((m) => m.to[0])).sort();
check('newsletter: sent through the batch API', r.res.status === 200 && batch.length === 1, r.data);
check('newsletter: only consenting customers, one per email', JSON.stringify(sentTo) === JSON.stringify(['ann@example.com', 'eve@example.com']), sentTo);
const first = batch[0] && batch[0].body[0];
const unsubUrl = first && (first.html.match(/href="(https:\/\/kauafragrances\.co\.za\/api\/newsletter\/unsubscribe\?t=[^"]+)"/) || [])[1];
check('newsletter: personal unsubscribe link in every email', batch[0] && batch[0].body.every((m) => /\/api\/newsletter\/unsubscribe\?t=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}/.test(m.html) && /Unsubscribe/.test(m.html) && /unsubscribe\?t=/.test(m.text)), first && first.html.slice(-600));
check('newsletter: List-Unsubscribe headers', first && /^<https:\/\/kauafragrances\.co\.za\/api\/newsletter\/unsubscribe\?t=/.test(first.headers['List-Unsubscribe']) && first.headers['List-Unsubscribe-Post'] === 'List-Unsubscribe=One-Click', first && first.headers);
check('newsletter: personalised', first && /^News for (Ann|Eve)$/.test(first.subject), first && first.subject);
const n1 = get('newsletters/n1');
check('newsletter: results recorded', n1.status === 'sent' && n1.recipients === 2 && n1.stats.sent === 2 && n1.stats.failed === 0 && n1.sentAt > 0, n1);
r = await call('/api/newsletter/send', { newsletterId: 'n1' }, admin);
check('newsletter: cannot be sent twice', r.res.status === 409, r.data);

// test send of a newsletter has a (dummy) unsubscribe link
resend = [];
r = await call('/api/email/test', { kind: 'newsletter', newsletterId: 'n1', to: 'owner@example.com' }, admin);
mail = resend.at(-1) && resend.at(-1).body;
check('newsletter test send includes unsubscribe link', r.res.status === 200 && mail && /unsubscribe\?t=test/.test(mail.html), r.data);

// failed batch -> back to draft so it can be retried
put('newsletters/n2', { subject: 'Again', preheader: '', status: 'draft', blocks: [{ id: 't', type: 'text', text: 'Hi' }] });
batchFail = 4;
r = await call('/api/newsletter/send', { newsletterId: 'n2' }, admin);
const n2 = get('newsletters/n2');
check('newsletter: total failure returns to draft with errors', r.res.status === 502 && n2.status === 'draft' && n2.stats.failed === 2 && n2.sendErrors.length === 1, n2);
batchFail = 0;

// ---------------------------------------------------------------- unsubscribe
const unsubPath = unsubUrl ? unsubUrl.replace('https://kauafragrances.co.za', '') : '/api/newsletter/unsubscribe?t=x';
const who = unsubUrl && unsubUrl.includes(Buffer.from('c1').toString('base64url')) ? 'customers/c1' : 'customers/c5';
r = await call(unsubPath, null, {}, 'HEAD');
check('unsubscribe: HEAD changes nothing', r.res.status === 200 && get(who).newsletter === true);
r = await call(unsubPath, null, {}, 'GET');
check('unsubscribe: GET sets newsletter=false and shows the page', r.res.status === 200 && get(who).newsletter === false &&
  /You&#39;re unsubscribed/.test(r.text) && /text\/html/.test(r.res.headers.get('Content-Type')), r.text.slice(0, 200));
check('unsubscribe: writes only keys the customer rules allow', JSON.stringify(Object.keys(patches.at(-1).body).sort()) === '["newsletter","newsletterAt"]', patches.at(-1));
r = await call(unsubPath, 'resubscribe=1', { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'https://kauafragrances.co.za' }, 'POST');
check('unsubscribe page: subscribe again', r.res.status === 200 && get(who).newsletter === true && /subscribed again/.test(r.text));
r = await call(unsubPath, 'List-Unsubscribe=One-Click', { 'Content-Type': 'application/x-www-form-urlencoded' }, 'POST');
check('unsubscribe: one-click POST works', r.res.status === 200 && get(who).newsletter === false);
patches = [];
const tampered = unsubPath.replace(/\.([A-Za-z0-9_-])/, (m, c) => '.' + (c === 'A' ? 'B' : 'A'));
r = await call(tampered, null, {}, 'GET');
check('unsubscribe: tampered token rejected', r.res.status === 400 && patches.length === 0, r.text.slice(0, 120));
const forged = '/api/newsletter/unsubscribe?t=' + Buffer.from('c5').toString('base64url') + '.' + 'A'.repeat(43);
r = await call(forged, null, {}, 'GET');
check('unsubscribe: forged token for another customer rejected', r.res.status === 400, r.res.status);
r = await call(unsubPath, null, {}, 'GET', Object.assign({}, env, { NEWSLETTER_SECRET: '' }));
check('unsubscribe: fails closed without the secret', r.res.status === 503 && patches.length === 0);

console.log(failures === 0 ? 'ALL EMAIL TESTS PASSED' : failures + ' EMAIL TEST(S) FAILED');
process.exit(failures === 0 ? 0 : 1);
