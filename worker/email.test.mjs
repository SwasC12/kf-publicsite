// Email templates + newsletters: run with `node worker/email.test.mjs`
// (also part of `npm run test:worker`). Firestore, Amazon SES and Firebase
// Auth are mocked with an in-memory store.
import worker from './index.js';
import { signV4 } from './ses.js';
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
const verifiedNow = new Set();
const put = (path, obj) => store.set(path, { fields: encFields(obj), updateTime: 'u' + (++tick) });
const get = (path) => (store.has(path) ? decFields(store.get(path).fields) : null);
const docPath = (u) => decodeURIComponent(String(u).split('/documents/').pop().split('?')[0]);

let ses = [];       // every SES SendEmail call: { url, headers, body, failed? }
let sesFail = 0;    // next N SES calls fail (MessageRejected)
let sesThrottle = 0; // next N SES calls are throttled (429)
let counterFail = false; // commits to counters/* fail (Firestore down)
let beforeCommit = null; // runs once just before the next non-counter commit
let patches = [];
// The email as the customer gets it, from an SES SendEmail body.
function decodeWords(v) {
  return String(v).replace(/=\?UTF-8\?B\?([^?]*)\?=\s*/g, (m, b) => Buffer.from(b, 'base64').toString('utf8'));
}
function sesMail(x) {
  if (!x) return null;
  const b = x.body;
  const simple = b.Content.Simple;
  return {
    to: b.Destination.ToAddresses, from: decodeWords(b.FromEmailAddress), replyTo: b.ReplyToAddresses,
    subject: decodeWords(simple.Subject.Data), html: simple.Body.Html.Data, text: simple.Body.Text && simple.Body.Text.Data,
    headers: Object.fromEntries((simple.Headers || []).map((h) => [h.Name, h.Value])),
  };
}
const sent = () => ses.filter((x) => !x.failed);
const lastMail = () => sesMail(sent().at(-1));
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });

globalThis.fetch = async function (input, opts = {}) {
  const url = String(input);
  if (url.includes('oauth2.googleapis.com/token')) return json({ access_token: 'tok', expires_in: 3600 });
  if (url.includes('identitytoolkit.googleapis.com')) {
    const reqBody = JSON.parse(opts.body || '{}');
    if (typeof reqBody.localId === 'string' && reqBody.emailVerified === true) { verifiedNow.add(reqBody.localId); return json({ localId: reqBody.localId }); }
    if (Array.isArray(reqBody.localId) && reqBody.localId.includes('c9')) {
      return json({ users: reqBody.localId.map((id) => id === 'c9' ? { localId: 'c9', email: 'newbie@example.com', displayName: 'Nia Newbie', emailVerified: verifiedNow.has('c9') } : { localId: id }) });
    }
    if (Array.isArray(reqBody.localId)) {
      // account records for the newsletter's verified-email check: auth email = profile email, unless overridden
      const authOverride = { x1: { email: 'attacker@example.com', emailVerified: true }, x2: { email: 'unver@example.com', emailVerified: false } };
      return json({ users: reqBody.localId.map((id) => {
        const d = store.get('customers/' + id);
        const profile = d ? decFields(d.fields).email : '';
        return Object.assign({ localId: id, email: String(profile || '').toLowerCase(), emailVerified: true }, authOverride[id] || {});
      }) });
    }
    const tok = reqBody.idToken;
    if (tok === 'admin-token') return json({ users: [{ localId: 'admin1', email: 'owner@example.com' }] });
    if (tok === 'ann-token') return json({ users: [{ localId: 'c1', email: 'ann@example.com', emailVerified: true }] });
    if (tok === 'newbie-token') return json({ users: [{ localId: 'c9', email: 'newbie@example.com', emailVerified: verifiedNow.has('c9') }] });
    return json({ error: { message: 'INVALID_ID_TOKEN' } }, 400);
  }
  if (url.includes('.amazonaws.com/')) {
    const body = JSON.parse(opts.body);
    if (sesThrottle > 0) { sesThrottle--; ses.push({ url, headers: opts.headers, body, failed: true }); return new Response(JSON.stringify({ message: 'Maximum sending rate exceeded.' }), { status: 429, headers: { 'Content-Type': 'application/json', 'x-amzn-ErrorType': 'TooManyRequestsException' } }); }
    if (sesFail > 0) { sesFail--; ses.push({ url, headers: opts.headers, body, failed: true }); return new Response(JSON.stringify({ message: 'Email address is not verified.' }), { status: 400, headers: { 'Content-Type': 'application/json', 'x-amzn-ErrorType': 'MessageRejected' } }); }
    ses.push({ url, headers: opts.headers, body });
    return json({ MessageId: 'm' + ses.length });
  }
  if (url.endsWith(':runQuery')) {
    const q = JSON.parse(opts.body).structuredQuery;
    const coll = q.from[0].collectionId;
    const ff = q.where && q.where.fieldFilter;
    let rows = [...store.entries()].filter(([k]) => k.startsWith(coll + '/'));
    // Customers: return EVERY customer, so the Worker's own consent check is what's tested.
    if (coll !== 'customers' && ff) rows = rows.filter(([, d]) => decFields(d.fields)[ff.field.fieldPath] === dec(ff.value));
    rows = rows.slice(q.offset || 0, (q.offset || 0) + (q.limit || 1000));
    return json(rows.map(([k, d]) => ({ document: { name: 'projects/test-project/databases/(default)/documents/' + k, fields: d.fields, updateTime: d.updateTime } })));
  }
  if (url.endsWith(':commit')) {
    const body = JSON.parse(opts.body);
    const counters = body.writes.every((w) => docPath(w.update.name).startsWith('counters/'));
    if (counters && counterFail) return json({ error: { code: 503, message: 'unavailable', status: 'UNAVAILABLE' } }, 503);
    if (!counters && beforeCommit) { const f = beforeCommit; beforeCommit = null; f(); }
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
      for (const t of w.updateTransforms || []) {
        if (t.increment) fields[t.fieldPath] = enc((Number(dec(fields[t.fieldPath])) || 0) + Number(dec(t.increment)));
      }
      store.set(path, { fields, updateTime: 'u' + (++tick) });
    }
    return json({ writeResults: body.writes.map((w) => ({
      transformResults: (w.updateTransforms || []).map((t) => store.get(docPath(w.update.name)).fields[t.fieldPath]),
    })) });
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
  AWS_ACCESS_KEY_ID: 'AKIDTEST', AWS_SECRET_ACCESS_KEY: 'aws-secret-for-tests', SES_REGION: 'eu-north-1',
  FIREBASE_SERVICE_ACCOUNT: sa, ADMIN_UID: 'admin1', FIREBASE_API_KEY: 'web-key',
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
let mail = lastMail();
check('no template: built-in status email is sent', r.res.status === 200 && mail && mail.subject === 'Your order KF-AAAAA is on its way' &&
  mail.html.includes('KAUĀ&nbsp;FRAGRANCES'), r.data);
ses = [];
r = await call('/api/send-email', { type: 'status', status: 'packaged', to: 'ann@example.com', name: 'Ann', reference: 'KF-PPPPP', total: 300 }, admin);
mail = lastMail();
check('packed: built-in "order packed" email', r.res.status === 200 && mail && mail.subject === 'Your order KF-PPPPP has been packed' &&
  /awaiting collection by our courier/.test(mail.html) && /tracking number/.test(mail.html), mail && mail.subject);
r = await call('/api/send-email', { type: 'status', status: 'packaged', to: 'ann@example.com', name: 'Ann', reference: 'KF-PPPPP' });
check('packed: admin only', r.res.status === 403, r.data);
r = await call('/api/send-email', {
  type: 'status', status: 'shipped', to: 'ann@example.com', name: 'Ann', reference: 'KF-AAAAA', total: 300,
  courier: 'Courier Guy', trackingNumber: 'TN1', trackingUrl: 'https://track.example/TN1',
}, admin);
mail = lastMail();
check('built-in tracking link works (safeUrl fixed)', mail && mail.html.includes('href="https://track.example/TN1"'), mail && mail.html.slice(0, 200));

// ---------------------------------------------------------------- template used when present
put('emailTemplates/welcome', {
  subject: 'Hello {{customer.firstName}}!', preheader: 'Hi there',
  blocks: [{ id: 'h', type: 'heading', text: 'Custom welcome for {{customer.name}}' }, { id: 'b', type: 'button', label: 'Shop', url: '{{shop.url}}' }],
});
put('emailTemplates/_brand', { brand: { accent: '#123b70', tagline: 'Custom tagline' } });
ses = [];
r = await call('/api/send-email', { type: 'welcome', to: 'ann@example.com', name: 'Ann <script>alert(1)</script> Lee' }, { Authorization: 'Bearer ann-token' });
mail = lastMail();
check('saved template is used', r.res.status === 200 && mail && mail.subject === 'Hello Ann!' && mail.html.includes('Custom welcome for'), mail && mail.subject);
check('variables are escaped in the html', mail && mail.html.includes('Ann &lt;script&gt;alert(1)&lt;/script&gt; Lee') && !mail.html.includes('<script>'));
check('plain-text alternative sent', mail && typeof mail.text === 'string' && mail.text.includes('CUSTOM WELCOME FOR'), mail && mail.text);
check('shop brand applied', mail && mail.html.includes('#123b70') && mail.html.includes('Custom tagline'));

// invalid saved template -> fallback
put('emailTemplates/restock', { subject: '', blocks: 'nope' });
ses = [];
r = await call('/api/send-email', { type: 'restock', to: 'ann@example.com', productName: 'Oud <b>' }, admin);
mail = lastMail();
check('invalid template falls back to built-in', r.res.status === 200 && mail && mail.subject === 'Back in stock: Oud <b>' && mail.html.includes('Oud &lt;b&gt;'), mail && mail.subject);

// status template with order lookup (items from the stored order)
put('orders/o1', { reference: 'KF-BBBBB', total: 450, subtotal: 450, deliveryFee: 0, items: [{ name: 'Velvet Oud', size: '50ml', qty: 1, price: 450 }], customer: { name: 'Ann Lee', email: 'ann@example.com' } });
put('emailTemplates/status-paid', { subject: 'Paid {{order.reference}}', preheader: '', blocks: [{ id: 'i', type: 'items' }, { id: 't', type: 'totals', text: 'Total paid' }] });
ses = [];
r = await call('/api/send-email', { type: 'status', status: 'paid', to: 'ann@example.com', name: 'Ann', reference: 'KF-BBBBB', total: 450 }, admin);
mail = lastMail();
check('status template gets the stored order items', mail && mail.subject === 'Paid KF-BBBBB' && mail.html.includes('Velvet Oud') && mail.html.includes('R450'), mail && mail.subject);

// ---------------------------------------------------------------- test-send endpoint
ses = [];
r = await call('/api/email/test', { key: 'order-receipt', to: 'owner@example.com' });
check('test send needs admin', r.res.status === 403 && ses.length === 0, r.data);
r = await call('/api/email/test', { key: 'order-receipt', to: 'owner@example.com' }, admin);
mail = lastMail();
check('test send: default design with sample data', r.res.status === 200 && mail && mail.subject === '[Test] Payment received — order KF-7Q2MX' && mail.html.includes('Velvet Oud'), r.data);
r = await call('/api/email/test', { key: 'welcome', to: 'owner@example.com', template: { subject: 'Draft {{customer.firstName}}', preheader: '', blocks: [{ id: 'a', type: 'text', text: 'unsaved' }] }, sampleData: { customer: { firstName: 'Zoe' } } }, admin);
mail = lastMail();
check('test send: unsaved editor template + sample data', r.res.status === 200 && mail.subject === '[Test] Draft Zoe' && mail.html.includes('unsaved'), r.data);

// ---------------------------------------------------------------- newsletters
put('customers/c1', { name: 'Ann Lee', email: 'ann@example.com', newsletter: true });
put('customers/c2', { name: 'Bob', email: 'bob@example.com', newsletter: false });
put('customers/c3', { name: 'Cara', email: 'cara@example.com' });
put('customers/c4', { name: 'Dup', email: 'ANN@example.com', newsletter: true });
put('customers/c5', { name: 'Eve', email: 'eve@example.com', newsletter: true });
// abuse cases: a profile that claims someone else's address, and an unverified account. Neither may be mailed.
put('customers/x1', { name: 'Mallory', email: 'victim@example.com', newsletter: true });
put('customers/x2', { name: 'Unverified', email: 'unver@example.com', newsletter: true });
put('newsletters/n1', {
  subject: 'News for {{customer.firstName}}', preheader: 'New scents', status: 'draft',
  blocks: [{ id: 'h', type: 'heading', text: 'Hello {{customer.firstName}}' }, { id: 'p', type: 'products', products: [{ name: 'Velvet Oud', price: 'R450', imageUrl: 'https://img.example/v.png', url: 'https://kauafragrances.co.za/product/p1' }] }],
});

ses = [];
r = await call('/api/newsletter/send', { newsletterId: 'n1' }, admin, 'POST', Object.assign({}, env, { NEWSLETTER_SECRET: '' }));
check('newsletter: fails closed without NEWSLETTER_SECRET', r.res.status === 503 && ses.length === 0 && get('newsletters/n1').status === 'draft', r.data);
r = await call('/api/newsletter/send', { newsletterId: 'n1' });
check('newsletter: admin only', r.res.status === 403 && ses.length === 0, r.data);

r = await call('/api/newsletter/send', { newsletterId: 'n1' }, admin);
const nlMails = sent().map(sesMail);
const sentTo = nlMails.map((m) => m.to[0]).sort();
check('newsletter: sent one email per subscriber through SES', r.res.status === 200 && nlMails.length === 2 && nlMails.every((m) => m.to.length === 1) && r.data.status === 'sent', r.data);
check('newsletter: only consenting customers, one per email', JSON.stringify(sentTo) === JSON.stringify(['ann@example.com', 'eve@example.com']), sentTo);
const first = nlMails[0];
const unsubUrl = first && (first.html.match(/href="(https:\/\/kauafragrances\.co\.za\/api\/newsletter\/unsubscribe\?t=[^"]+)"/) || [])[1];
check('newsletter: personal unsubscribe link in every email', nlMails.length > 0 && nlMails.every((m) => /\/api\/newsletter\/unsubscribe\?t=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}/.test(m.html) && /Unsubscribe/.test(m.html) && /unsubscribe\?t=/.test(m.text)), first && first.html.slice(-600));
check('newsletter: List-Unsubscribe headers (SES Content.Simple.Headers)', nlMails.every((m) => /^<https:\/\/kauafragrances\.co\.za\/api\/newsletter\/unsubscribe\?t=/.test(m.headers['List-Unsubscribe']) && m.headers['List-Unsubscribe-Post'] === 'List-Unsubscribe=One-Click') && first && /^<https:\/\/kauafragrances\.co\.za\/api\/newsletter\/unsubscribe\?t=/.test(first.headers['List-Unsubscribe']) && first.headers['List-Unsubscribe-Post'] === 'List-Unsubscribe=One-Click', first && first.headers);
check('newsletter: personalised', first && /^News for (Ann|Eve)$/.test(first.subject), first && first.subject);
const n1 = get('newsletters/n1');
check('newsletter: results recorded', n1.status === 'sent' && n1.recipients === 2 && n1.stats.sent === 2 && n1.stats.failed === 0 && n1.sentAt > 0, n1);
check('newsletter: cursor + lease recorded on the doc', n1.sendCursor === 'c5' && n1.sendLeaseUntil === 0, n1);
r = await call('/api/newsletter/send', { newsletterId: 'n1' }, admin);
check('newsletter: cannot be sent twice', r.res.status === 409, r.data);

// test send of a newsletter has a (dummy) unsubscribe link
ses = [];
r = await call('/api/email/test', { kind: 'newsletter', newsletterId: 'n1', to: 'owner@example.com' }, admin);
mail = lastMail();
check('newsletter test send includes unsubscribe link', r.res.status === 200 && mail && /unsubscribe\?t=test/.test(mail.html), r.data);

// every send failed -> back to draft so it can be retried
put('newsletters/n2', { subject: 'Again', preheader: '', status: 'draft', blocks: [{ id: 't', type: 'text', text: 'Hi' }] });
sesFail = 4;
r = await call('/api/newsletter/send', { newsletterId: 'n2' }, admin);
const n2 = get('newsletters/n2');
check('newsletter: total failure returns to draft with errors', r.res.status === 502 && n2.status === 'draft' && n2.stats.failed === 2 && n2.sendErrors.length === 1, n2);
check('newsletter: SES error is readable', /MessageRejected: Email address is not verified/.test(n2.sendErrors[0] || ''), n2.sendErrors);
sesFail = 0;

// chosen customers: only the picked ones, at their own account email, once per address
put('newsletters/n3', {
  subject: 'Hi {{customer.firstName}}', preheader: '', status: 'draft', audience: 'selected',
  pickedRecipients: [{ uid: 'c2', name: 'Bob Smith' }, { uid: 'x1', name: 'Mallory' }, { uid: 'c1', name: 'Ann Lee' }, { uid: 'c4', name: 'Dup' }, { uid: 'bad/../c5', name: 'Evil' }, { uid: 'nobody', name: 'Ghost' }],
  blocks: [{ id: 't', type: 'text', text: 'A note just for you' }],
});
ses = [];
r = await call('/api/newsletter/send', { newsletterId: 'n3' }, admin);
const pickedTo = sent().map(sesMail).map((m) => m.to[0]).sort();
check('chosen customers: only the picked ones', r.res.status === 200 && JSON.stringify(pickedTo) === JSON.stringify(['ann@example.com', 'attacker@example.com', 'bob@example.com']), pickedTo);
check('chosen customers: subscribers not picked are not mailed', !pickedTo.includes('eve@example.com'));
check('chosen customers: mailed at the account email, never a profile email', !pickedTo.includes('victim@example.com'));
check('chosen customers: greeting uses the picked name', sent().map(sesMail).some((m) => m.subject === 'Hi Bob'), sent().map(sesMail).map((m) => m.subject));
check('chosen customers: recorded on the doc', get('newsletters/n3').status === 'sent' && get('newsletters/n3').recipients === 3, get('newsletters/n3'));
put('newsletters/n5', { subject: 'Nobody', preheader: '', status: 'draft', audience: 'selected', pickedRecipients: [], blocks: [{ id: 't', type: 'text', text: 'Hi' }] });
ses = [];
r = await call('/api/newsletter/send', { newsletterId: 'n5' }, admin);
check('chosen customers: none picked -> nothing sent', r.res.status === 400 && ses.length === 0 && /has an account email/.test(r.data.error || ''), r.data);

// everyone (custom emails): every customer account, at its own account email, once per address
put('newsletters/n7', { subject: 'Sorry {{customer.firstName}}', preheader: '', status: 'draft', kind: 'custom', audience: 'all', blocks: [{ id: 't', type: 'text', text: 'Our apologies' }] });
ses = [];
r = await call('/api/newsletter/send', { newsletterId: 'n7' }, admin);
const allTo = sent().map(sesMail).map((m) => m.to[0]).sort();
check('everyone: every customer account, once per address, at the account email', r.res.status === 200 && JSON.stringify(allTo) === JSON.stringify(['ann@example.com', 'attacker@example.com', 'bob@example.com', 'cara@example.com', 'eve@example.com', 'unver@example.com']), allTo);
check('everyone: includes customers who never opted in to news (an apology is not marketing)', allTo.includes('bob@example.com') && allTo.includes('cara@example.com'));
check('everyone: never a profile-only address', !allTo.includes('victim@example.com'));

// ---------------------------------------------------------------- unsubscribe
const unsubPath = unsubUrl ? unsubUrl.replace('https://kauafragrances.co.za', '') : '/api/newsletter/unsubscribe?t=x';
const who = unsubUrl && unsubUrl.includes(Buffer.from('c1').toString('base64url')) ? 'customers/c1' : 'customers/c5';
r = await call(unsubPath, null, {}, 'HEAD');
check('unsubscribe: HEAD changes nothing', r.res.status === 200 && get(who).newsletter === true);
r = await call(unsubPath, null, {}, 'GET');
check('unsubscribe: GET only asks for confirmation (a link scanner cannot unsubscribe anyone)', r.res.status === 200 && get(who).newsletter === true &&
  /name="confirm"/.test(r.text) && /Yes, unsubscribe me/.test(r.text), r.text.slice(0, 200));
r = await call(unsubPath, 'confirm=1', { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'https://kauafragrances.co.za' }, 'POST');
check('unsubscribe: confirm button sets newsletter=false and shows the page', r.res.status === 200 && get(who).newsletter === false &&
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

// ---------------------------------------------------------------- SigV4 signer (AWS test suite)
{
  const creds = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY', region: 'us-east-1', service: 'service', amzDate: '20150830T123600Z' };
  const g = await signV4(Object.assign({ method: 'GET', url: 'https://example.amazonaws.com/' }, creds));
  check('SigV4: AWS test-suite vector get-vanilla', g.Authorization === 'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31', g.Authorization);
  const pv = await signV4(Object.assign({ method: 'POST', url: 'https://example.amazonaws.com/' }, creds));
  check('SigV4: AWS test-suite vector post-vanilla', pv.Authorization === 'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5da7c1a2acd57cee7505fc6676e4e544621c30862966e37dddb68e92efbe5d6b', pv.Authorization);
}

// ---------------------------------------------------------------- SES request shape
const SAST = new Date(Date.now() + 2 * 3600000).toISOString();
const DAY = 'counters/email-day-' + SAST.slice(0, 10);
const MONTH = 'counters/email-month-' + SAST.slice(0, 7);
const statusMail = { type: 'status', status: 'shipped', to: 'ann@example.com', name: 'Ann', reference: 'KF-AAAAA', total: 300 };
put(DAY, { count: 0 });
put(MONTH, { count: 0 });
ses = [];
r = await call('/api/send-email', statusMail, admin, 'POST', Object.assign({}, env, { SES_CONFIGURATION_SET: 'kaua-default' }));
{
  const x = ses[0];
  const b = x && x.body;
  check('SES: POST to the SESv2 endpoint in SES_REGION', r.res.status === 200 && ses.length === 1 && x.url === 'https://email.eu-north-1.amazonaws.com/v2/email/outbound-emails', x && x.url);
  check('SES: SigV4 Authorization header', x && /^AWS4-HMAC-SHA256 Credential=AKIDTEST\/\d{8}\/eu-north-1\/ses\/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=[0-9a-f]{64}$/.test(x.headers.Authorization) &&
    /^\d{8}T\d{6}Z$/.test(x.headers['X-Amz-Date']), x && x.headers);
  check('SES: secret never sent', x && !JSON.stringify(x).includes('aws-secret-for-tests'));
  check('SES: From is RFC 2047 encoded (non-ASCII name), To/Reply-To set', b && b.FromEmailAddress === '=?UTF-8?B?' + Buffer.from('Kauā Fragrances').toString('base64') + '?= <orders@kauafragrances.co.za>' &&
    b.Destination.ToAddresses[0] === 'ann@example.com' && b.ReplyToAddresses[0] === 'orders@kauafragrances.co.za', b && [b.FromEmailAddress, b.ReplyToAddresses]);
  check('SES: Simple content, UTF-8 subject/html/text, configuration set', b && b.Content.Simple.Subject.Charset === 'UTF-8' && b.Content.Simple.Body.Html.Charset === 'UTF-8' &&
    b.Content.Simple.Body.Html.Data.includes('KAUĀ') && b.ConfigurationSetName === 'kaua-default' && !b.Content.Simple.Headers, b && b.Content.Simple.Subject);
  check('spend guard: one email counted today and this month', get(DAY).count === 1 && get(MONTH).count === 1, [get(DAY), get(MONTH)]);
}
{
  ses = [];
  r = await call('/api/send-email', { type: 'restock', to: 'ann@example.com', productName: 'Oud — Noir' }, admin);
  const m = lastMail();
  check('SES: non-ASCII subject arrives intact (encoded-word)', r.res.status === 200 && m && m.subject === 'Back in stock: Oud — Noir' && /^[\x20-\x7e]+$/.test(ses[0].body.Content.Simple.Subject.Data), m && m.subject);
}
{
  ses = [];
  sesThrottle = 1;
  r = await call('/api/send-email', statusMail, admin);
  check('SES: retried once after throttling (429)', r.res.status === 200 && ses.length === 2 && ses[0].failed && !ses[1].failed, ses.length);
  ses = [];
  sesThrottle = 2;
  r = await call('/api/send-email', statusMail, admin);
  check('SES: gives up after one retry', r.res.status === 502 && ses.length === 2, ses.length);
  sesThrottle = 0;
}

// ---------------------------------------------------------------- spend guard
put(DAY, { count: 300 });
put(MONTH, { count: 300 });
store.delete('counters/email-blocked');
ses = [];
r = await call('/api/send-email', statusMail, admin);
check('daily cap: send blocked with a clear message', r.res.status === 429 && ses.length === 0 &&
  r.data.error === 'Daily email limit reached (300). Raise the daily limit in the admin app (Email tab) if this is expected.', r.data);
check('daily cap: counted reservation rolled back', get(DAY).count === 300 && get(MONTH).count === 300, [get(DAY), get(MONTH)]);
check('daily cap: counters/email-blocked recorded', get('counters/email-blocked') && get('counters/email-blocked').at > 0 &&
  /Daily email limit reached \(300\)/.test(get('counters/email-blocked').reason), get('counters/email-blocked'));
store.delete('welcomeSent/c1');
r = await call('/api/send-email', { type: 'welcome', to: 'ann@example.com', name: 'Ann' }, { Authorization: 'Bearer ann-token' });
check('daily cap: applies to every email (welcome too)', r.res.status === 429 && ses.length === 0, r.data);

// welcome mail is optional: it cannot use the last quarter of the day (kept for receipts), and only goes out once per account
put(DAY, { count: 240 });
put(MONTH, { count: 240 });
store.delete('welcomeSent/c1');
ses = [];
r = await call('/api/send-email', { type: 'welcome', to: 'ann@example.com', name: 'Ann' }, { Authorization: 'Bearer ann-token' });
check('reserve: welcome refused inside the receipts reserve', r.res.status === 429 && ses.length === 0, r.data);
r = await call('/api/send-email', statusMail, admin);
check('reserve: an order mail still goes out in the same spot', r.res.status === 200 && ses.length === 1, r.data);
put(DAY, { count: 10 });
put(MONTH, { count: 10 });
store.delete('welcomeSent/c1');
ses = [];
r = await call('/api/send-email', { type: 'welcome', to: 'ann@example.com', name: 'Ann' }, { Authorization: 'Bearer ann-token' });
r = await call('/api/send-email', { type: 'welcome', to: 'ann@example.com', name: 'Ann' }, { Authorization: 'Bearer ann-token' });
check('welcome: sent once per account, the repeat is a no-op', ses.length === 1, ses.length);
// back to the state the following spend-guard tests expect
put(DAY, { count: 300 });
put(MONTH, { count: 300 });
ses = [];
r = await call('/api/send-email', statusMail, admin, 'POST', Object.assign({}, env, { EMAIL_DAILY_LIMIT: '301' }));
check('daily cap: EMAIL_DAILY_LIMIT raises it', r.res.status === 200 && ses.length === 1 && get(DAY).count === 301, r.data);
put(DAY, { count: 1000 });
ses = [];
r = await call('/api/send-email', statusMail, admin, 'POST', Object.assign({}, env, { EMAIL_DAILY_LIMIT: '50000' }));
check('daily cap: env can never exceed the hard ceiling (1000)', r.res.status === 429 && ses.length === 0 && /Daily email limit reached \(1000\)/.test(r.data.error), r.data);
r = await call('/api/send-email', statusMail, admin, 'POST', Object.assign({}, env, { EMAIL_DAILY_LIMIT: 'lots' }));
check('daily cap: a junk env value falls back to the default', r.res.status === 429 && /\(300\)/.test(r.data.error), r.data);

put(DAY, { count: 0 });
put(MONTH, { count: 3000 });
ses = [];
r = await call('/api/send-email', statusMail, admin);
check('monthly cap: send blocked', r.res.status === 429 && ses.length === 0 &&
  r.data.error === 'Monthly email limit reached (3000). Raise the monthly limit in the admin app (Email tab) if this is expected.' && get(MONTH).count === 3000, r.data);
put(MONTH, { count: 10000 });
r = await call('/api/send-email', statusMail, admin, 'POST', Object.assign({}, env, { EMAIL_MONTHLY_LIMIT: '99999' }));
check('monthly cap: hard ceiling (10000)', r.res.status === 429 && ses.length === 0 && /\(10000\)/.test(r.data.error), r.data);
r = await call('/api/email/test', { key: 'order-receipt', to: 'owner@example.com' }, admin);
check('monthly cap: test sends are counted too', r.res.status === 429 && ses.length === 0, r.data);

put(MONTH, { count: 10 });
counterFail = true;
ses = [];
r = await call('/api/send-email', statusMail, admin);
check('fails closed: counter write fails -> nothing sent', r.res.status === 503 && ses.length === 0 && /spend counter/.test(r.data.error), r.data);
r = await call('/api/email/test', { key: 'welcome', to: 'owner@example.com' }, admin);
check('fails closed: test send too', r.res.status === 503 && ses.length === 0, r.data);
counterFail = false;
r = await call('/api/send-email', statusMail, admin, 'POST', Object.assign({}, env, { FIREBASE_SERVICE_ACCOUNT: '' }));
check('fails closed: no Firestore -> nothing sent', r.res.status === 503 && ses.length === 0, r.data);

// usage endpoint
put(DAY, { count: 12 });
put(MONTH, { count: 340 });
r = await call('/api/email/usage', null, {}, 'GET');
check('usage: admin only', r.res.status === 403, r.data);
r = await call('/api/email/usage', null, Object.assign({ Origin: 'https://admin.example' }, admin), 'GET');
check('usage: today, month, limits, lastBlocked', r.res.status === 200 && r.data.today === 12 && r.data.month === 340 && r.data.dailyLimit === 300 &&
  r.data.monthlyLimit === 3000 && r.data.lastBlocked && r.data.lastBlocked.at > 0, r.data);
check('usage: CORS allows GET from the admin app', /GET/.test(r.res.headers.get('Access-Control-Allow-Methods') || ''), r.res.headers.get('Access-Control-Allow-Methods'));
r = await call('/api/email/usage', null, admin, 'GET', Object.assign({}, env, { EMAIL_DAILY_LIMIT: '5000', EMAIL_MONTHLY_LIMIT: '20' }));
check('usage: limits shown are the effective ones', r.data.dailyLimit === 1000 && r.data.monthlyLimit === 20, r.data);

// ---------------------------------------------------------------- newsletters: limits, runs, cursor, lease
async function cron(e = env) {
  let p;
  await worker.scheduled({}, e, { waitUntil: (x) => { p = x; } });
  await p;
}
for (const k of [...store.keys()]) if (k.startsWith('customers/')) store.delete(k);
const subs = ['s01', 's02', 's03', 's04', 's05', 's06', 's07'];
for (const id of subs) put('customers/' + id, { name: 'Sub ' + id, email: id + '@example.com', newsletter: true });
put('customers/s00', { name: 'No', email: 'no@example.com', newsletter: false });
const nlDoc = { subject: 'Big news', preheader: '', status: 'draft', blocks: [{ id: 't', type: 'text', text: 'Hi {{customer.firstName}}' }] };

put(DAY, { count: 0 });
put(MONTH, { count: 2995 });
put('newsletters/n3', nlDoc);
ses = [];
r = await call('/api/newsletter/send', { newsletterId: 'n3' }, admin);
check('newsletter: refused when subscribers > what is left this month', r.res.status === 429 && ses.length === 0 &&
  r.data.error === 'Not sent: 7 subscribers, but only 5 emails are left this month (2995 of 3000 used). Raise the monthly limit in the admin app (Email tab) or wait until next month.' &&
  get('newsletters/n3').status === 'draft' && get(MONTH).count === 2995, r.data);
check('newsletter: refusal recorded for the admin', /Not sent: 7 subscribers/.test(get('counters/email-blocked').reason), get('counters/email-blocked'));

put(MONTH, { count: 0 });
const runEnv = Object.assign({}, env, { NEWSLETTER_PER_RUN: '3' });
ses = [];
r = await call('/api/newsletter/send', { newsletterId: 'n3' }, admin, 'POST', runEnv);
let n3 = get('newsletters/n3');
check('newsletter run 1: first 3 sent, still "sending"', r.res.status === 200 && r.data.status === 'sending' && r.data.sent === 3 && r.data.total === 7 &&
  n3.status === 'sending' && n3.sendCursor === 's03' && n3.stats.sent === 3 && n3.recipients === 7 && ses.length === 3, r.data);
check('newsletter run 1: reserved on the counters', get(DAY).count === 3 && get(MONTH).count === 3, [get(DAY), get(MONTH)]);
r = await call('/api/newsletter/send', { newsletterId: 'n3' }, admin, 'POST', runEnv);
check('newsletter: admin cannot start it again while sending', r.res.status === 409 && ses.length === 3, r.data);

await cron(runEnv);
n3 = get('newsletters/n3');
check('newsletter run 2 (cron): next 3 from the cursor', n3.status === 'sending' && n3.sendCursor === 's06' && n3.stats.sent === 6 && ses.length === 6, n3);
await cron(runEnv);
n3 = get('newsletters/n3');
const nlTo = ses.map((x) => x.body.Destination.ToAddresses[0]);
check('newsletter run 3 (cron): done -> "sent"', n3.status === 'sent' && n3.stats.sent === 7 && n3.stats.failed === 0 && n3.recipients === 7 && n3.sentAt > 0, n3);
check('newsletter: every subscriber exactly once, nobody twice', nlTo.length === 7 && new Set(nlTo).size === 7 &&
  JSON.stringify([...nlTo].sort()) === JSON.stringify(subs.map((x) => x + '@example.com')), nlTo);
check('newsletter: every email has List-Unsubscribe headers', ses.every((x) => {
  const h = Object.fromEntries((x.body.Content.Simple.Headers || []).map((y) => [y.Name, y.Value]));
  return /^<https:\/\/kauafragrances\.co\.za\/api\/newsletter\/unsubscribe\?t=/.test(h['List-Unsubscribe']) && h['List-Unsubscribe-Post'] === 'List-Unsubscribe=One-Click';
}), ses[0] && ses[0].body.Content.Simple.Headers);
check('newsletter: counted once per email', get(DAY).count === 7 && get(MONTH).count === 7, [get(DAY), get(MONTH)]);
await cron(runEnv);
check('newsletter: cron after "sent" sends nothing more', ses.length === 7);

// Lease: a run in progress (lease not expired) is never continued.
put('newsletters/n4', Object.assign({}, nlDoc, { status: 'sending', sendCursor: 's02', stats: { sent: 2, failed: 0 }, recipients: 7, sendLeaseUntil: Date.now() + 120000 }));
ses = [];
await cron(runEnv);
check('lease: a held lease blocks a concurrent run', ses.length === 0 && get('newsletters/n4').sendCursor === 's02', get('newsletters/n4'));
// Two runs racing for an expired lease: the doc changes between read and claim -> the claim fails.
put('newsletters/n4', Object.assign({}, nlDoc, { status: 'sending', sendCursor: 's02', stats: { sent: 2, failed: 0 }, recipients: 7, sendLeaseUntil: Date.now() - 1000 }));
beforeCommit = () => { const d = store.get('newsletters/n4'); store.set('newsletters/n4', { fields: d.fields, updateTime: 'u' + (++tick) }); };
await cron(runEnv);
check('lease: losing the updateTime race sends nothing', beforeCommit === null && ses.length === 0 && get('newsletters/n4').sendCursor === 's02', get('newsletters/n4'));
beforeCommit = null;
// Old-style "sending" docs (no cursor) are never resumed from the start.
put('newsletters/n4', Object.assign({}, nlDoc, { status: 'sending', recipients: 7 }));
await cron(runEnv);
check('lease: a "sending" doc without a cursor is left alone', ses.length === 0, get('newsletters/n4'));
store.delete('newsletters/n4');

// Daily limit reached mid-newsletter: pauses until tomorrow, never over the cap.
put('newsletters/n5', nlDoc);
put(DAY, { count: 297 });
ses = [];
r = await call('/api/newsletter/send', { newsletterId: 'n5' }, admin, 'POST', runEnv);
let n5 = get('newsletters/n5');
check('newsletter: run is cut to what today still allows, then pauses', r.res.status === 200 && ses.length === 3 && n5.status === 'sending' && n5.stats.sent === 3 && get(DAY).count === 300, r.data);
await cron(runEnv);
n5 = get('newsletters/n5');
check('newsletter: paused until tomorrow (no sends over the daily cap)', ses.length === 3 && n5.sendLeaseUntil > Date.now() && /today's email limit \(300\)/.test(n5.sendNote) && get(DAY).count === 300, n5);
store.delete('newsletters/n5');

// ---------------------------------------------------------------- welcome only after verification
for (const k of [...store.keys()]) if (/^counters\/email-/.test(k)) store.delete(k);
store.delete('welcomeSent/c9');
put('customers/c9', { name: 'Nia Newbie', email: 'newbie@example.com' });
ses = [];
r = await call('/api/send-email', { type: 'welcome', to: 'newbie@example.com', name: 'Nia' }, { Authorization: 'Bearer newbie-token' });
check('welcome: not sent to an unverified account', r.res.status === 200 && r.data.skipped === 'unverified' && ses.length === 0 && !get('welcomeSent/c9'), r.data);
const vtoken = 'b'.repeat(64);
const vhash = crypto.createHash('sha256').update(vtoken).digest('hex');
put('emailVerifications/' + vhash, { uid: 'c9', email: 'newbie@example.com', next: '/account', expiresAt: Date.now() + 3600000, used: false, createdAt: Date.now() });
r = await call('/api/verify-email', { token: vtoken });
const welcomeMail = sent().map(sesMail).find((m) => m.to[0] === 'newbie@example.com');
check('verify-email: verifies the account', r.res.status === 200 && r.data.ok === true && verifiedNow.has('c9') && get('emailVerifications/' + vhash).used === true, r.data);
check('verify-email: then sends the welcome email (once)', !!welcomeMail && /Nia/.test(welcomeMail.subject + welcomeMail.html) && !!get('welcomeSent/c9'), welcomeMail && welcomeMail.subject);
const before = ses.length;
r = await call('/api/verify-email', { token: vtoken });
r = await call('/api/send-email', { type: 'welcome', to: 'newbie@example.com', name: 'Nia' }, { Authorization: 'Bearer newbie-token' });
check('welcome: never sent twice (link reopened, old app asking again)', ses.length === before, ses.length - before);

// ---------------------------------------------------------------- caps set from the admin app
r = await call('/api/email/limits', { daily: 500, monthly: 5000 });
check('limits: admin only', r.res.status === 403, r.data);
r = await call('/api/email/limits', { daily: 5000, monthly: 6000 }, admin);
check('limits: daily above the ceiling refused', r.res.status === 400 && /between 1 and 1000/.test(r.data.error), r.data);
r = await call('/api/email/limits', { daily: 500, monthly: 400 }, admin);
check('limits: monthly below daily refused', r.res.status === 400, r.data);
r = await call('/api/email/limits', { daily: 'lots', monthly: 5000 }, admin);
check('limits: junk refused', r.res.status === 400, r.data);
r = await call('/api/email/limits', { daily: 500, monthly: 5000 }, admin);
check('limits: saved', r.res.status === 200 && get('serverConfig/email').daily === 500 && get('serverConfig/email').monthly === 5000, r.data);
r = await call('/api/email/usage', null, admin, 'GET');
check('limits: usage reports the new caps and the ceilings', r.data.dailyLimit === 500 && r.data.monthlyLimit === 5000 && r.data.dailyCeiling === 1000 && r.data.monthlyCeiling === 10000, r.data);
put(DAY, { count: 300 });
ses = [];
r = await call('/api/send-email', statusMail, admin);
check('limits: the new daily cap takes effect (301st email of the day goes out)', r.res.status === 200 && ses.length === 1, r.data);
put(DAY, { count: 500 });
r = await call('/api/send-email', statusMail, admin);
check('limits: and still stops at the new cap', r.res.status === 429 && /\(500\)/.test(r.data.error || ''), r.data);
store.delete(DAY);

console.log(failures === 0 ? 'ALL EMAIL TESTS PASSED' : failures + ' EMAIL TEST(S) FAILED');
process.exit(failures === 0 ? 0 : 1);
