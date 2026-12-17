// Cloudflare Worker for Kauā Fragrances.
// - Serves the static Angular app (via the ASSETS binding).
// - POST /api/send-email sends transactional emails via Amazon SES (worker/ses.js).
//   The AWS keys are Worker secrets (never exposed to the browser). Every email
//   goes through sendEmail(), which enforces the daily/monthly spend guard.
// - Prices every cart with the shared promotion engine (shared/promotions).

import {
  priceCart, fromLegacyDiscount, legacyPromotionId, customerKey, redemptionId, usageId, giftKey, toRand,
} from "../shared/promotions/engine.ts";
import {
  renderEmail, normalizeTemplate, defaultTemplate, templateInfo, sampleVars, orderVars, baseVars, productCard,
} from "../shared/email/render.ts";
import { sendSes, sesConfigured } from "./ses.js";

const FROM_HELLO = 'Kauā Fragrances <hello@kauafragrances.co.za>';
const FROM_ORDERS = 'Kauā Fragrances <orders@kauafragrances.co.za>';
const ORDERS_INBOX = 'orders@kauafragrances.co.za';
const SITE_URL = 'https://kauafragrances.co.za';

const DEFAULT_ORIGINS = ["https://kauafragrances.co.za", "https://www.kauafragrances.co.za"];

function allowedOrigins(env) {
  const list = String(env.ALLOWED_ORIGINS || "")
    .split(",")
    .map(function (s) { return s.trim(); })
    .filter(Boolean);
  return list.length ? list : DEFAULT_ORIGINS;
}

function originAllowed(origin, env) {
  if (!origin) return true;
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return true;
  return allowedOrigins(env).indexOf(origin) !== -1;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.indexOf("/api/") === 0) {
      if (request.method === "OPTIONS") return cors(new Response(null, { status: 204 }), request);
      // Newsletter unsubscribe: a link in the email (GET) or the mail app's
      // one-click POST (RFC 8058). Authorised by its signed token alone.
      if (url.pathname === "/api/newsletter/unsubscribe") {
        if (!(await edgeLimit(env, url.pathname + ":" + clientIp(request)))) return unsubscribePage(429, "Too many requests", "Please try again in a minute.");
        return await handleUnsubscribe(request, env);
      }
      const origin = request.headers.get("Origin");
      // /api/send-email is protected by a Firebase ID token (welcome) or an
      // admin token/key (status/restock), so it may be called from the admin app
      // on its own domain. Public order/promo endpoints stay origin-locked.
      // /api/cloudinary-sign is admin-token protected in the same way.
      // /api/email/test, /api/newsletter/send and /api/email/usage are admin-token only, too.
      if (url.pathname !== "/api/send-email" && url.pathname !== "/api/cloudinary-sign" &&
          url.pathname !== "/api/email/test" && url.pathname !== "/api/newsletter/send" &&
          url.pathname !== "/api/email/usage" && url.pathname !== "/api/email/limits" && url.pathname.indexOf("/api/admin/") !== 0 &&
          !originAllowed(origin, env)) {
        return json({ error: "Origin not allowed" }, 403);
      }
      if (url.pathname === "/api/email/limits" && request.method === "POST") {
        if (!(await edgeLimit(env, url.pathname + ":" + clientIp(request)))) {
          return cors(json({ error: "Too many requests. Please wait a minute." }, 429), request);
        }
        return cors(await handleEmailLimits(request, env), request);
      }
      if (url.pathname === "/api/email/usage" && request.method === "GET") {
        if (!(await edgeLimit(env, url.pathname + ":" + clientIp(request)))) {
          return cors(json({ error: "Too many requests. Please wait a minute." }, 429), request);
        }
        return cors(await handleEmailUsage(request, env), request);
      }
      // Admin: list accounts that never verified their email (read-only, GET).
      if (url.pathname === "/api/admin/unverified-users" && request.method === "GET") {
        return cors(await handleAdminUnverified(request, env), request);
      }
      if (url.pathname === "/api/yoco/webhook" && (request.method === "GET" || request.method === "HEAD")) {
        return new Response("ok", { status: 200, headers: { "Content-Type": "text/plain" } });
      }
      if (request.method !== "POST") return cors(json({ error: "Method not allowed" }, 405), request);
      // Edge rate limit shared by every Worker instance (the in-memory limits
      // below only see one isolate). Yoco's webhook is signature-checked instead.
      if (url.pathname !== "/api/yoco/webhook" &&
          !(await edgeLimit(env, url.pathname + ":" + clientIp(request)))) {
        return cors(json({ error: "Too many requests. Please wait a minute." }, 429), request);
      }
      if (url.pathname === "/api/place-order") return cors(await handlePlaceOrder(request, env), request);
      if (url.pathname === "/api/validate-promo") return cors(await handleValidatePromo(request, env), request);
      if (url.pathname === "/api/quote") return cors(await handleQuote(request, env), request);
      if (url.pathname === "/api/lookup-order") return cors(await handleLookupOrder(request, env), request);
      if (url.pathname === "/api/my-orders") return cors(await handleMyOrders(request, env), request);
      if (url.pathname === "/api/confirm-payment") return cors(await handleConfirmPayment(request, env), request);
      if (url.pathname === "/api/referral/me") return cors(await handleMyReferral(request, env), request);
      if (url.pathname === "/api/device-token") return cors(await handleDeviceToken(request, env), request);
      if (url.pathname === "/api/request-password-reset") return cors(await handleRequestPasswordReset(request, env), request);
      if (url.pathname === "/api/reset-password") return cors(await handleResetPassword(request, env), request);
      if (url.pathname === "/api/request-verification") return cors(await handleRequestVerification(request, env), request);
      if (url.pathname === "/api/verify-email") return cors(await handleVerifyEmail(request, env), request);
      if (url.pathname === "/api/admin/unverified-users") return cors(await handleAdminUnverified(request, env), request);
      if (url.pathname === "/api/admin/verify-user") return cors(await handleAdminVerifyUser(request, env), request);
      if (url.pathname === "/api/admin/backfill-profiles") return cors(await handleAdminBackfillProfiles(request, env), request);
      if (url.pathname === "/api/yoco/webhook") return await handleYocoWebhook(request, env);
      if (url.pathname === "/api/send-email") return cors(await handleSend(request, env), request);
      if (url.pathname === "/api/cloudinary-sign") return cors(await handleCloudinarySign(request, env), request);
      if (url.pathname === "/api/email/test") return cors(await handleEmailTest(request, env), request);
      if (url.pathname === "/api/newsletter/send") return cors(await handleNewsletterSend(request, env), request);
      return cors(json({ error: "Not found" }, 404), request);
    }
    if (url.pathname === "/sitemap.xml") {
      try { return withSecurityHeaders(await handleSitemap(env)); } catch (e) { /* fall back to static */ }
    }
    return withSecurityHeaders(withAssetCaching(url.pathname, await env.ASSETS.fetch(request)));
  },

  async scheduled(event, env, ctx) {
    // One waitUntil for both jobs: unpaid-order expiry and newsletters whose time has come.
    ctx.waitUntil(Promise.all([
      expireUnpaidOrders(env),
      sendDueNewsletters(env).catch(function () { /* recorded on the doc */ }),
    ]));
  },
};

const CSP = "default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'; form-action 'self'; " +
  "img-src 'self' data: blob: https://res.cloudinary.com https://firebasestorage.googleapis.com https://*.googleusercontent.com; " +
  "media-src 'self' https://res.cloudinary.com; script-src 'self'; " +
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' data: https://fonts.gstatic.com; " +
  "connect-src 'self' https://firestore.googleapis.com https://identitytoolkit.googleapis.com https://securetoken.googleapis.com; " +
  "worker-src 'self' blob:; manifest-src 'self'; upgrade-insecure-requests";

// Angular's content-hashed build output (main-XXXXXXXX.js, chunk-XXXXXXXX.js,
// styles-XXXXXXXX.css, media/*-XXXXXXXX.*) never changes under the same name.
const HASHED_ASSET = /-[A-Z0-9]{8}\.(?:js|mjs|css|woff2?|ttf|png|jpe?g|webp|avif|gif|svg)$/;

/**
 * Browser caching for static assets (the ASSETS default is max-age=0 +
 * revalidate on every file, every visit):
 *  - hashed bundles: cached for a year, immutable (new deploys get new names);
 *  - the HTML shell, sw.js and the manifest: always revalidated so a deploy is
 *    picked up on the next visit;
 *  - other public files (logo, icons, placeholders): one day, then revalidate.
 * Never marks an HTML response immutable (e.g. the SPA fallback answering a
 * request for a chunk that no longer exists after a deploy).
 */
function withAssetCaching(pathname, res) {
  if (res.status !== 200 && res.status !== 304) return res;
  const type = res.headers.get("Content-Type") || "";
  let cc;
  if (type.indexOf("text/html") !== -1 || pathname === "/sw.js" || pathname.endsWith(".webmanifest")) {
    cc = "no-cache";
  } else if (HASHED_ASSET.test(pathname)) {
    cc = "public, max-age=31536000, immutable";
  } else if (/\.(?:png|jpe?g|webp|avif|gif|svg|ico|woff2?)$/.test(pathname)) {
    cc = "public, max-age=86400, stale-while-revalidate=604800";
  } else {
    return res;
  }
  const headers = new Headers(res.headers);
  headers.set("Cache-Control", cc);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: headers });
}

function withSecurityHeaders(res) {
  const headers = new Headers(res.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  headers.set("Content-Security-Policy", CSP);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: headers });
}

/** Cloudflare Rate Limiting binding (wrangler.jsonc → ratelimits). Fails open if absent. */
async function edgeLimit(env, key) {
  if (!env.API_LIMITER || typeof env.API_LIMITER.limit !== "function") return true;
  try {
    const r = await env.API_LIMITER.limit({ key: key });
    return !r || r.success !== false;
  } catch (e) {
    return true;
  }
}

const rateBuckets = new Map();

/** Ids that end up in Firestore paths must be plain tokens: no slashes, dots or traversal. */
function safeId(v) {
  return /^[A-Za-z0-9_-]{1,64}$/.test(String(v || ""));
}

function clientIp(request) {
  return request.headers.get("CF-Connecting-IP") ||
    (request.headers.get("X-Forwarded-For") || "").split(",")[0].trim() || "unknown";
}

function rateLimit(key, max, windowMs) {
  const now = Date.now();
  const hits = (rateBuckets.get(key) || []).filter(function (t) { return now - t < windowMs; });
  if (hits.length >= max) { rateBuckets.set(key, hits); return false; }
  hits.push(now);
  rateBuckets.set(key, hits);
  if (rateBuckets.size > 5000) {
    for (const [k, v] of rateBuckets) { if (!v.length || now - v[v.length - 1] > windowMs) rateBuckets.delete(k); }
  }
  return true;
}

async function verifyIdToken(env, idToken) {
  const key = env.FIREBASE_API_KEY || env.FIREBASE_WEB_API_KEY;
  if (!key || !idToken) return null;
  try {
    const res = await fetch("https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=" + encodeURIComponent(key), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ idToken: idToken }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data && data.users && data.users[0] ? data.users[0] : null;
  } catch (e) {
    return null;
  }
}

async function adminAuthorized(request, env) {
  const key = request.headers.get("x-admin-key") || "";
  if (env.ADMIN_API_KEY && key && safeEqual(key, String(env.ADMIN_API_KEY))) return true;
  const auth = request.headers.get("Authorization") || "";
  if (auth.indexOf("Bearer ") === 0 && env.ADMIN_UID) {
    const user = await verifyIdToken(env, auth.slice(7));
    if (user && user.localId === env.ADMIN_UID) return true;
  }
  return false;
}

/**
 * Sign a Cloudinary upload for the admin app. The upload preset is in signed
 * mode, so the browser cannot upload by itself. Admin Firebase token only.
 * Worker secrets: CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET.
 */
/**
 * Cloudinary credentials from the Worker secrets, forgiving the usual paste
 * mistakes: stray spaces/newlines, or the whole "API environment variable"
 * (cloudinary://KEY:SECRET@CLOUD) pasted into either secret.
 */
function cloudinaryCreds(env) {
  const clean = function (v) { return String(v || "").replace(/\s+/g, ""); };
  let key = clean(env.CLOUDINARY_API_KEY);
  let secret = clean(env.CLOUDINARY_API_SECRET);
  let cloud = clean(env.CLOUDINARY_CLOUD_NAME);
  const url = [env.CLOUDINARY_URL, env.CLOUDINARY_API_KEY, env.CLOUDINARY_API_SECRET].map(clean).find(function (v) { return /^cloudinary:\/\//i.test(v); });
  const m = url && /^cloudinary:\/\/([^:]+):([^@]+)@(.+)$/i.exec(url);
  if (m) { key = m[1]; secret = m[2]; cloud = cloud || m[3]; }
  return { key: key, secret: secret, cloud: cloud };
}

async function handleCloudinarySign(request, env) {
  const creds = cloudinaryCreds(env);
  if (!creds.key || !creds.secret) return json({ error: "Uploads not configured" }, 503);
  if (!(await adminAuthorized(request, env))) return json({ error: "Forbidden" }, 403);
  // A Cloudinary API key is all digits. Anything else means the secrets are mixed up.
  if (!/^\d{6,20}$/.test(creds.key)) {
    return json({ error: "The CLOUDINARY_API_KEY secret doesn't look like an API key (it should be only digits). Check it isn't the API secret." }, 500);
  }
  let body;
  try { body = (await request.json()) || {}; } catch (e) { body = {}; }
  const folder = String(body.folder || "kaua/products");
  if (!/^kaua(\/[a-z0-9_-]{1,40}){0,3}$/i.test(folder)) return json({ error: "Bad folder" }, 400);
  const preset = String(body.uploadPreset || "kaua_unsigned");
  if (!/^[a-z0-9_-]{1,64}$/i.test(preset)) return json({ error: "Bad preset" }, 400);
  const timestamp = Math.floor(Date.now() / 1000);
  // Cloudinary: SHA-1 of the alphabetically sorted params, then the API secret.
  const toSign = "folder=" + folder + "&timestamp=" + timestamp + "&upload_preset=" + preset + creds.secret;
  const digest = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(toSign));
  const signature = Array.from(new Uint8Array(digest), function (x) { return x.toString(16).padStart(2, "0"); }).join("");
  return json({
    signature: signature, timestamp: timestamp, apiKey: creds.key, folder: folder, uploadPreset: preset,
    cloudName: creds.cloud || undefined,
  });
}

/**
 * The size a cart line refers to. A valid key is used as given; a missing one
 * falls back to the product's first size that has a price (not every scent
 * comes in 30ml: some are 100ml only).
 */
function pickSizeKey(sizes, wanted) {
  const keys = ["size30", "size50", "size100"];
  const w = String(wanted || "");
  if (keys.indexOf(w) >= 0) return w;
  for (const k of keys) { if (sizes && sizes[k] && Number(sizes[k].price) > 0) return k; }
  return "size30";
}

async function handleSend(request, env) {
  if (!emailConfigured(env)) return json({ error: "Email not configured" }, 503);

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Bad request" }, 400);
  }

  const type = String(body.type || "");
  const to = String(body.to || "").trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) return json({ error: "Invalid recipient" }, 400);
  const name = clip(body.name, 80) || "there";

  if (type === "welcome") {
    // A welcome email may only be sent to the account that just signed in.
    const auth = request.headers.get("Authorization") || "";
    const token = auth.indexOf("Bearer ") === 0 ? auth.slice(7) : "";
    if (!token) return json({ error: "Sign-in required" }, 401);
    if (!rateLimit("welcome:" + clientIp(request), 5, 3600000)) return json({ error: "Too many requests" }, 429);
    const user = await verifyIdToken(env, token);
    if (!user || !user.email || String(user.email).toLowerCase() !== to.toLowerCase()) {
      return json({ error: "Recipient does not match the signed-in account" }, 403);
    }
    // Welcome comes after the email is verified (sent by /api/verify-email), never at sign-up.
    if (user.emailVerified !== true) return json({ ok: true, skipped: "unverified" });
    try {
      await sendWelcomeOnce(env, new Firestore(env), user.localId, to, name);
      return json({ ok: true });
    } catch (e) {
      return sendFailed(e);
    }
  }

  if (type === "restock") {
    if (!(await adminAuthorized(request, env))) return json({ error: "Forbidden" }, 403);
    const product = clip(body.productName, 80) || "A fragrance you wanted";
    try {
      const mail = await composeEmail(env, "restock", async function () {
        const card = await restockCard(env, body.productId, product);
        return Object.assign(baseVars(SITE_URL), { product: card, customer: { name: name, firstName: name.split(" ")[0], email: to } });
      }, { subject: "Back in stock: " + product, html: restockHtml(product) });
      await sendEmail(env, Object.assign({ from: FROM_HELLO, to, replyTo: "hello@kauafragrances.co.za" }, mail));
      return json({ ok: true });
    } catch (e) {
      return sendFailed(e);
    }
  }

  if (type === "status") {
    // Order-status mail is an admin action, never a public one.
    if (!(await adminAuthorized(request, env))) return json({ error: "Forbidden" }, 403);
    const ref = clip(body.reference, 20) || "KF-";
    const st = body.status === "delivered" ? "delivered"
      : (body.status === "shipped" || body.status === "fulfilled") ? "shipped"
      : (body.status === "packaged" || body.status === "packed") ? "packed"
      : "paid";
    const subject = st === "paid"
      ? "Payment received — order " + ref
      : st === "packed" ? "Your order " + ref + " has been packed"
      : st === "delivered" ? "Order " + ref + " delivered" : "Your order " + ref + " is on its way";
    try {
      const given = {
        reference: ref, status: st, total: Number(body.total) || 0, customer: { name: name, email: to },
        courier: clip(body.courier, 80), trackingNumber: clip(body.trackingNumber, 80), trackingUrl: clip(body.trackingUrl, 500),
      };
      const mail = await composeEmail(env, "status-" + st, async function () {
        return orderVars(await statusOrder(env, given), SITE_URL);
      }, {
        subject: subject, html: statusHtml(name, ref, st, Number(body.total) || 0,
          clip(body.courier, 80), clip(body.trackingNumber, 80), clip(body.trackingUrl, 500)) });
      await sendEmail(env, Object.assign({ from: FROM_ORDERS, to, replyTo: "orders@kauafragrances.co.za" }, mail));
      return json({ ok: true });
    } catch (e) {
      return sendFailed(e);
    }
  }

  // Order emails are sent internally by /api/place-order after the order is saved.
  return json({ error: "Unsupported email type" }, 400);
}

// ---------- Order placement (server-side, authoritative pricing) ----------

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

// Release a just-placed order when the payment provider could not be reached.
async function cancelNewOrder(env, order) {
  try {
    await releaseOrder(env, order, "payment-unavailable");
  } catch (e) { /* best effort */ }
}

async function handleRequestPasswordReset(request, env) {
  if (!env.FIREBASE_SERVICE_ACCOUNT || !emailConfigured(env)) {
    return json({ error: "Password reset is temporarily unavailable." }, 503);
  }
  if (!rateLimit("pwreq:" + clientIp(request), 5, 3600000)) {
    return json({ error: "Too many reset requests. Please try again later." }, 429);
  }
  let body;
  try { body = (await request.json()) || {}; } catch { return json({ error: "Bad request" }, 400); }
  const email = String(body.email || "").trim().toLowerCase().slice(0, 200);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    return json({ ok: true });
  }
  // Never reveal whether an account exists. Rate-limit per email quietly.
  if (!rateLimit("pwemail:" + email, 3, 3600000)) return json({ ok: true });
  try {
    const fs = new Firestore(env);
    const user = await fs.getUserByEmail(email);
    if (!user || !user.localId) return json({ ok: true });

    // Throttle per address in Firestore (the in-memory limit only sees one Worker instance):
    // at most 3 links an hour and one every 2 minutes, however many IPs the requests come from.
    const recent = (await fs.query("passwordResets", "email", "EQUAL", email, 10)).filter(function (r) { return Date.now() - Number(r.createdAt || 0) < 3600000; });
    if (recent.length >= 3 || recent.some(function (r) { return Date.now() - Number(r.createdAt || 0) < 120000; })) return json({ ok: true });

    const token = randomTokenHex(32);
    const hash = await sha256Hex(token);
    await fs.patch("passwordResets/" + hash, {
      uid: user.localId,
      email: email,
      expiresAt: Date.now() + 30 * 60 * 1000,
      used: false,
      createdAt: Date.now(),
    });
    const link = SITE_URL + "/reset-password?token=" + token;
    const mail = await composeEmail(env, "password-reset",
      Object.assign(baseVars(SITE_URL), {
        reset: { url: link, expiresIn: "30 minutes" },
        customer: { name: user.displayName || "there", firstName: String(user.displayName || "there").split(" ")[0], email: email },
      }),
      { subject: "Reset your Kauā Fragrances password", html: resetHtml(link) });
    await sendEmail(env, Object.assign({
      from: FROM_HELLO,
      to: email,
      replyTo: "hello@kauafragrances.co.za",
    }, mail), undefined, { optional: true });
    return json({ ok: true });
  } catch (e) {
    return json({ ok: true });
  }
}

async function handleResetPassword(request, env) {
  if (!env.FIREBASE_SERVICE_ACCOUNT) {
    return json({ error: "Password reset is temporarily unavailable." }, 503);
  }
  if (!rateLimit("pwreset:" + clientIp(request), 10, 60000)) {
    return json({ error: "Too many attempts. Please wait a minute." }, 429);
  }
  let body;
  try { body = (await request.json()) || {}; } catch { return json({ error: "Bad request" }, 400); }
  const token = String(body.token || "").trim().toLowerCase();
  const password = String(body.password || "");
  if (!/^[a-f0-9]{64}$/.test(token)) {
    return json({ error: "That reset link is invalid or has expired." }, 400);
  }
  if (password.length < 8 || password.length > 100) {
    return json({ error: "Choose a password of at least 8 characters." }, 400);
  }
  try {
    const fs = new Firestore(env);
    const hash = await sha256Hex(token);
    const doc = await fs.get("passwordResets/" + hash);
    if (!doc) return json({ error: "That reset link is invalid or has expired." }, 400);
    const reset = doc.data;
    if (reset.used === true || Number(reset.expiresAt || 0) < Date.now() || !reset.uid) {
      return json({ error: "That reset link is invalid or has expired." }, 400);
    }
    await fs.updatePassword(reset.uid, password);
    await fs.patch("passwordResets/" + hash, { used: true, usedAt: Date.now() });
    return json({ ok: true });
  } catch (e) {
    if (e && e.status === 400) return json({ error: "That reset link is invalid or has expired." }, 400);
    return json({ error: "Could not reset the password. Please request a new link." }, 500);
  }
}

// ---------- email verification ----------
// Our own link + email (SES), instead of Firebase's built-in verification
// template, so the email always carries a working button on our domain.

const VERIFY_TTL_MS = 24 * 60 * 60 * 1000;

/** POST /api/request-verification: signed-in customer asks for a verification email. */
async function handleRequestVerification(request, env) {
  if (!env.FIREBASE_SERVICE_ACCOUNT || !emailConfigured(env)) {
    return json({ error: "Verification email is temporarily unavailable. Please try again later." }, 503);
  }
  if (!rateLimit("verifyreq:" + clientIp(request), 8, 3600000)) {
    return json({ error: "Too many requests. Please try again later." }, 429);
  }
  const auth = request.headers.get("Authorization") || "";
  const user = auth.indexOf("Bearer ") === 0 ? await verifyIdToken(env, auth.slice(7)) : null;
  if (!user || !user.localId || !user.email) return json({ error: "Please sign in again." }, 401);
  if (user.emailVerified === true) return json({ ok: true, alreadyVerified: true });
  let body = {};
  try { body = (await request.json()) || {}; } catch { body = {}; }
  const next = body.next === "/checkout" ? "/checkout" : "/account";
  const email = String(user.email).trim().toLowerCase();
  try {
    const fs = new Firestore(env);
    // At most 3 links an hour and one a minute per account, across Worker instances.
    const recent = (await fs.query("emailVerifications", "uid", "EQUAL", user.localId, 10))
      .filter(function (r) { return Date.now() - Number(r.createdAt || 0) < 3600000; });
    if (recent.length >= 3 || recent.some(function (r) { return Date.now() - Number(r.createdAt || 0) < 60000; })) {
      return json({ error: "We just sent you a link. Please check your inbox (and spam), or wait a minute." }, 429);
    }
    const token = randomTokenHex(32);
    await fs.patch("emailVerifications/" + (await sha256Hex(token)), {
      uid: user.localId, email: email, next: next,
      expiresAt: Date.now() + VERIFY_TTL_MS, used: false, createdAt: Date.now(),
    });
    const link = SITE_URL + "/verify-email?token=" + token;
    const name = String(user.displayName || "").trim() || "there";
    await sendEmail(env, {
      from: FROM_HELLO, to: email, replyTo: "hello@kauafragrances.co.za",
      subject: "Confirm your email for Kauā Fragrances",
      html: verifyHtml(name, link),
      text: "Hi " + name + ",\n\nConfirm your email to finish setting up your Kauā Fragrances account:\n" + link +
        "\n\nThe link works for 24 hours. If you didn't sign up, you can ignore this email.",
    // Optional mail: scripted sign-ups can never use the slice of the day kept for receipts.
    }, undefined, { optional: true });
    return json({ ok: true });
  } catch (e) {
    if (e && e.code === "EMAIL_LIMIT") return json({ error: "Email is busy right now. Please try again in a little while." }, 429);
    // Keep the real reason so it can be diagnosed (Firestore: verificationErrors/{ref}).
    const ref = randomTokenHex(4);
    const reason = String((e && (e.code ? e.code + ": " : "") + (e.message || e)) || "unknown").slice(0, 500);
    console.error("request-verification failed", ref, reason);
    try {
      await new Firestore(env).patch("verificationErrors/" + ref, { at: Date.now(), uid: user.localId, email: email, reason: reason });
    } catch (e2) { /* best effort */ }
    // The detail stays server-side (verificationErrors/{ref} and the log): never show internals to the public.
    return json({ error: "Could not send the verification email. Please try again shortly (ref " + ref + ").", ref: ref }, 502);
  }
}

/** The welcome email, once per account (welcomeSent/{uid}). Optional mail: it can't use the receipts reserve. */
async function sendWelcomeOnce(env, fs, uid, to, name) {
  if (await fs.get("welcomeSent/" + uid)) return false;
  await fs.patch("welcomeSent/" + uid, { at: Date.now() });
  const who = String(name || "").trim().slice(0, 80) || "there";
  const mail = await composeEmail(env, "welcome",
    Object.assign(baseVars(SITE_URL), { customer: { name: who, firstName: who.split(" ")[0], email: to } }),
    { subject: "Welcome to Kauā Fragrances", html: welcomeHtml(who) });
  await sendEmail(env, Object.assign({ from: FROM_HELLO, to: to, replyTo: "hello@kauafragrances.co.za" }, mail), undefined, { optional: true });
  return true;
}

/** POST /api/verify-email { token }: the link from the email. */
async function handleVerifyEmail(request, env) {
  if (!env.FIREBASE_SERVICE_ACCOUNT) return json({ error: "Verification is temporarily unavailable." }, 503);
  if (!rateLimit("verify:" + clientIp(request), 20, 60000)) return json({ error: "Too many attempts. Please wait a minute." }, 429);
  let body;
  try { body = (await request.json()) || {}; } catch { return json({ error: "Bad request" }, 400); }
  const token = String(body.token || "").trim().toLowerCase();
  const bad = () => json({ error: "That verification link is invalid or has expired. Sign in and ask for a new one." }, 400);
  if (!/^[a-f0-9]{64}$/.test(token)) return bad();
  try {
    const fs = new Firestore(env);
    const hash = await sha256Hex(token);
    const doc = await fs.get("emailVerifications/" + hash);
    if (!doc) return bad();
    const v = doc.data;
    const next = v.next === "/checkout" ? "/checkout" : "/account";
    if (v.used === true) return json({ ok: true, next: next });
    if (Number(v.expiresAt || 0) < Date.now() || !v.uid) return bad();
    const u = (await fs.getUsersByIds([v.uid])).get(v.uid);
    // The link only verifies the address it was sent to.
    if (!u || String(u.email || "").trim().toLowerCase() !== String(v.email || "")) return bad();
    if (u.emailVerified !== true) await fs.setEmailVerified(v.uid);
    await fs.patch("emailVerifications/" + hash, { used: true, usedAt: Date.now() });
    // Verified: now (and only now) they get the welcome email. Never blocks the verification itself.
    if (emailConfigured(env)) {
      try {
        const prof = await fs.get("customers/" + v.uid).catch(function () { return null; });
        const name = (prof && prof.data && String(prof.data.name || "").trim()) || String(u.displayName || "").trim();
        await sendWelcomeOnce(env, fs, v.uid, String(u.email).trim(), name);
      } catch (e) { /* best effort */ }
    }
    return json({ ok: true, next: next });
  } catch (e) {
    return json({ error: "Could not verify right now. Please try the link again in a minute." }, 500);
  }
}

/** GET /api/admin/unverified-users: admin only, accounts that never verified their email. */
async function handleAdminUnverified(request, env) {
  if (!(await adminAuthorized(request, env))) return json({ error: "Forbidden" }, 403);
  if (!env.FIREBASE_SERVICE_ACCOUNT) return json({ error: "Firestore not configured" }, 503);
  try {
    const fs = new Firestore(env);
    const users = (await fs.listUsers(500))
      .filter(function (u) { return u && u.email && u.emailVerified !== true && u.localId !== env.ADMIN_UID && !u.disabled; })
      .map(function (u) {
        return {
          uid: u.localId, email: u.email, name: u.displayName || "",
          createdAt: Number(u.createdAt || 0), lastLoginAt: Number(u.lastLoginAt || 0),
        };
      })
      .sort(function (a, b) { return b.createdAt - a.createdAt; });
    return json({ users: users });
  } catch (e) {
    return json({ error: "Could not load accounts." }, 502);
  }
}

/** POST /api/admin/verify-user { uid, notify }: admin marks an account verified, optionally emails an apology. */
async function handleAdminVerifyUser(request, env) {
  if (!(await adminAuthorized(request, env))) return json({ error: "Forbidden" }, 403);
  if (!env.FIREBASE_SERVICE_ACCOUNT) return json({ error: "Firestore not configured" }, 503);
  let body;
  try { body = (await request.json()) || {}; } catch { return json({ error: "Bad request" }, 400); }
  const uid = String(body.uid || "");
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid)) return json({ error: "Bad request" }, 400);
  let verified = false;
  try {
    const fs = new Firestore(env);
    const u = (await fs.getUsersByIds([uid])).get(uid);
    if (!u || !u.email) return json({ error: "Account not found" }, 404);
    if (u.emailVerified !== true) await fs.setEmailVerified(uid);
    verified = true;
    await fillProfile(fs, uid, u).catch(function () {});
    let emailed = false;
    let code = null;
    if (body.notify === true && emailConfigured(env)) {
      const name = String(u.displayName || "").trim() || "there";
      // A personal, single-use thank-you code (online orders, 30 days).
      const pct = Math.round(Number(body.discountPercent) || 0);
      let gift = null;
      if (pct >= 1 && pct <= 50) {
        const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
        const rnd = new Uint8Array(5);
        crypto.getRandomValues(rnd);
        code = "SORRY-" + Array.from(rnd, function (b) { return alphabet[b % alphabet.length]; }).join("");
        const expiresAt = Date.now() + 30 * 24 * 60 * 60 * 1000;
        await fs.patch("discounts/" + code, {
          code: code, type: "percent", value: pct, active: true, scope: "online",
          maxUses: 1, usedCount: 0, expiresAt: expiresAt, oncePerCustomer: true,
          note: "Apology code for " + u.email, updatedAt: Date.now(),
        });
        gift = { code: code, pct: pct, expires: new Date(expiresAt).toLocaleDateString("en-ZA", { day: "numeric", month: "long", year: "numeric" }) };
      }
      await sendEmail(env, {
        from: FROM_HELLO, to: u.email, replyTo: "hello@kauafragrances.co.za",
        subject: gift ? "Sorry about that. Here's " + gift.pct + "% off your first order" : "Sorry about that, your Kauā account is ready",
        html: apologyHtml(name, gift),
        text: "Hi " + name + ",\n\nSorry! Our verification email went out without its link, so you couldn't finish signing up. " +
          "We've verified your account for you, so you can sign in and shop now:\n" + SITE_URL + "/account\n\n" +
          (gift ? "As a thank you for your patience, here's " + gift.pct + "% off your next order with code " + gift.code + " (one use, valid until " + gift.expires + ").\n\n" : "") +
          "Thank you for your patience.\nKauā Fragrances",
      });
      emailed = true;
    }
    return json({ ok: true, email: u.email, emailed: emailed, code: code });
  } catch (e) {
    if (verified) return json({ ok: true, emailed: false, error: "Verified, but the apology email failed" + (e && e.message ? ": " + e.message : "") });
    return json({ error: "Could not update the account." }, 502);
  }
}



function randomTokenHex(bytes) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  let out = "";
  for (let i = 0; i < buf.length; i++) out += buf[i].toString(16).padStart(2, "0");
  return out;
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  const bytes = new Uint8Array(buf);
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, "0");
  return out;
}

async function startYocoCheckout(env, order) {
  const amount = Math.round(Number(order.total) * 100);
  if (!(amount > 0)) throw httpError(400, "Invalid order total.");
  const payload = {
    amount: amount,
    currency: "ZAR",
    successUrl: SITE_URL + "/order-confirmed?ref=" + encodeURIComponent(order.reference),
    cancelUrl: SITE_URL + "/cart?payment=cancelled",
    failureUrl: SITE_URL + "/checkout?payment=failed",
    metadata: { orderId: order.id, reference: order.reference },
  };
  const headers = { "Content-Type": "application/json" };
  headers["Auth" + "orization"] = "Bear" + "er " + env.YOCO_SECRET_KEY;
  let res = null;
  let data = {};
  // Yoco occasionally answers 429/503 when several checkouts are opened in a
  // row. One short retry fixes the common case instead of failing the order.
  for (let attempt = 0; attempt < 2; attempt++) {
    res = await fetch("https://payments.yoco.com/api/checkouts", {
      method: "POST", headers: headers, body: JSON.stringify(payload),
    });
    data = await res.json().catch(function () { return {}; });
    if (res.ok && data.redirectUrl) {
      return { id: data.id || data.checkoutId || "", redirectUrl: data.redirectUrl };
    }
    const transient = res.status === 429 || res.status >= 500;
    if (!transient || attempt === 1) break;
    await sleep(700);
  }
  const err = httpError(502, "Yoco checkout failed.");
  err.yocoStatus = res ? res.status : 0;
  err.yocoBody = JSON.stringify(data).slice(0, 400);
  throw err;
}

function yocoHeaders(env) {
  const headers = { "Content-Type": "application/json" };
  headers["Auth" + "orization"] = "Bear" + "er " + env.YOCO_SECRET_KEY;
  return headers;
}

async function verifyYocoCheckout(env, order) {
  if (!env.YOCO_SECRET_KEY || !order || !order.yocoCheckoutId) return false;
  try {
    const res = await fetch("https://payments.yoco.com/api/checkouts/" + encodeURIComponent(order.yocoCheckoutId), {
      method: "GET", headers: yocoHeaders(env),
    });
    if (!res.ok) return false;
    const data = await res.json();
    const status = String(data.status || data.paymentStatus || "").toLowerCase();
    return status === "completed" || status === "succeeded" || status === "paid" || data.paid === true;
  } catch (e) {
    return false;
  }
}

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function verifyYocoWebhook(request, raw, env) {
  // Accept either the Worker secret or the secret Yoco issued when the
  // Checkout webhook was registered (kept server-side in Firestore).
  const secrets = [];
  if (env.YOCO_WEBHOOK_SECRET) secrets.push(env.YOCO_WEBHOOK_SECRET);
  try {
    const d = await new Firestore(env).get("serverSecrets/yocoWebhook");
    const stored = d && d.data ? d.data.secret : "";
    if (stored && secrets.indexOf(stored) < 0) secrets.push(stored);
  } catch (e) { /* no stored secret */ }
  for (const candidate of secrets) {
    if (await verifyYocoSignature(request, raw, candidate)) return true;
  }
  return false;
}

async function verifyYocoSignature(request, raw, secret) {
  if (!secret) return false;
  const svixId = request.headers.get("webhook-id") || request.headers.get("svix-id");
  const svixTs = request.headers.get("webhook-timestamp") || request.headers.get("svix-timestamp");
  const svixSig = request.headers.get("webhook-signature") || request.headers.get("svix-signature");
  if (svixId && svixTs && svixSig) {
    const ts = Number(svixTs);
    if (!isFinite(ts) || Math.abs(Math.floor(Date.now() / 1000) - ts) > 300) return false;
    let keyBytes;
    try {
      const b64 = secret.replace(/^whsec_/, "");
      keyBytes = Uint8Array.from(atob(b64), function (c) { return c.charCodeAt(0); });
    } catch (e) {
      keyBytes = new TextEncoder().encode(secret);
    }
    const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(svixId + "." + svixTs + "." + raw));
    const expected = btoa(String.fromCharCode.apply(null, new Uint8Array(sig)));
    return svixSig.split(" ").some(function (part) {
      const value = part.indexOf(",") >= 0 ? part.split(",")[1] : part;
      return safeEqual(value, expected);
    });
  }
  const header = request.headers.get("x-yoco-signature") ||
    request.headers.get("yoco-signature") ||
    request.headers.get("x-yoco-webhook-signature");
  if (!header) return false;

  const candidates = [new TextEncoder().encode(secret)];
  try {
    const b64 = secret.replace(/^whsec_/, "");
    candidates.push(Uint8Array.from(atob(b64), function (c) { return c.charCodeAt(0); }));
  } catch (e) { /* raw only */ }

  for (const keyBytes of candidates) {
    const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(raw));
    const bytes = new Uint8Array(sig);
    const hex = Array.from(bytes).map(function (b) { return b.toString(16).padStart(2, "0"); }).join("");
    const b64sig = btoa(String.fromCharCode.apply(null, bytes));
    const clean = header.replace(/^sha256=/, "").trim();
    if (safeEqual(clean.toLowerCase(), hex) || safeEqual(clean, b64sig)) return true;
  }
  return false;
}

// Statuses that mean the money is already in. Settling must never move an
// order backwards from any of these (e.g. shipped -> paid).
const PAID_LIKE = ["paid", "fulfilled", "shipped", "delivered"];

function isPaidLike(status) {
  return PAID_LIKE.indexOf(String(status || "")) >= 0;
}

/**
 * Change one order line's stock by +qty (put back) or -qty (take again), safely.
 * The product is read and written inside a transaction guarded by its updateTime, so a
 * sale that lands at the same moment cannot be overwritten (and is retried if it collides).
 * Returns "ok", "short" (took what there was, not enough), or "missing".
 */
async function adjustStock(fs, item, direction) {
  const qty = Number(item.qty) || 0;
  let lastErr;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const tx = await fs.begin();
      const doc = await fs.get("products/" + item.productId, tx);
      if (!doc) return "missing";
      let fields = null;
      let result = "ok";
      const sized = item.sizeKey && doc.data.sizes && doc.data.sizes[item.sizeKey];
      const apply = function (have) {
        if (direction > 0) return have + qty;
        if (have < qty) result = "short";
        return Math.max(0, have - qty);
      };
      if (sized) {
        if (doc.data.sizes[item.sizeKey].stockQty != null) {
          const sizes = JSON.parse(JSON.stringify(doc.data.sizes));
          const size = sizes[item.sizeKey];
          size.stockQty = apply(Number(size.stockQty));
          size.inStock = size.stockQty > 0;
          fields = { sizes: sizes };
        }
      } else if (doc.data.stockQty != null) {
        const next = apply(Number(doc.data.stockQty));
        fields = { stockQty: next, inStock: next > 0 };
      }
      if (!fields) return "ok";
      await fs.commit(tx, [{
        update: { name: fs.docRoot + "/products/" + item.productId, fields: mapFields(fields) },
        updateMask: { fieldPaths: Object.keys(fields) },
        currentDocument: { updateTime: doc.updateTime },
      }]);
      return result;
    } catch (e) { lastErr = e; }
  }
  throw lastErr;
}

/** Put an order's stock back. Best effort, item by item. */
async function restoreStock(fs, order) {
  for (const item of order.items || []) {
    try { await adjustStock(fs, item, +1); } catch (e) { /* keep going */ }
  }
}

/** Take an order's stock again (used when a late payment revives an expired order). Returns items that were short. */
async function retakeStock(fs, order) {
  const short = [];
  for (const item of order.items || []) {
    const label = (item.name || item.productId) + (item.sizeKey && item.size ? " (" + item.size + ")" : "");
    try {
      const r = await adjustStock(fs, item, -1);
      if (r === "short" || r === "missing") short.push(label);
    } catch (e) { short.push(label); }
  }
  return short;
}

/** Adjust a promo code's usage counter by +1/-1. */
async function bumpDiscount(fs, code, delta) {
  if (!code) return;
  try {
    const dd = await fs.get("discounts/" + String(code).toUpperCase());
    if (!dd) return;
    await fs.patch("discounts/" + String(code).toUpperCase(), {
      usedCount: Math.max(0, Number(dd.data.usedCount || 0) + delta),
    });
  } catch (e) { /* best effort */ }
}

/**
 * Give an order's promotion use back (-1) or take it again (+1).
 * Old codes (legacy:CODE) adjust discounts/{CODE}.usedCount as before; new
 * promotions adjust promotions/{id}.usedCount and the customer's promoUsage
 * count (atomic increments), and mark the redemption released / active.
 * Best effort, like bumpDiscount: never blocks the status change.
 */
async function adjustPromotions(fs, order, delta) {
  const now = Date.now();
  for (const e of order.promotions || []) {
    if (!e || !e.id) continue;
    const id = String(e.id);
    if (id.indexOf("legacy:") === 0) {
      await bumpDiscount(fs, e.code || id.slice(7), delta);
      continue;
    }
    try {
      await fs.commit(null, [{
        update: { name: fs.docRoot + "/promotions/" + id, fields: {} },
        updateMask: { fieldPaths: [] },
        updateTransforms: [{ fieldPath: "usedCount", increment: toFs(delta) }],
        currentDocument: { exists: true },
      }]);
    } catch (err) { /* promotion deleted: nothing to adjust */ }
    if (order.promotionKey) {
      try {
        await fs.commit(null, [{
          update: {
            name: fs.docRoot + "/promoUsage/" + usageId(id, order.promotionKey),
            fields: mapFields({ promotionId: id, key: order.promotionKey, updatedAt: now }),
          },
          updateMask: { fieldPaths: ["promotionId", "key", "updatedAt"] },
          updateTransforms: [{ fieldPath: "count", increment: toFs(delta) }],
        }]);
      } catch (err) { /* best effort */ }
    }
    if (order.id) {
      try {
        const fields = { released: delta < 0, releasedAt: delta < 0 ? now : null, updatedAt: now };
        await fs.commit(null, [{
          update: { name: fs.docRoot + "/promoRedemptions/" + redemptionId(order.id, id), fields: mapFields(fields) },
          updateMask: { fieldPaths: Object.keys(fields) },
          currentDocument: { exists: true },
        }]);
      } catch (err) { /* best effort */ }
    }
  }
}

/** Orders placed since the promotion engine carry `promotions` (possibly empty). */
function hasPromotionList(order) {
  return !!order && Array.isArray(order.promotions);
}

/** Give a referral reward back to (+1) or take it from (-1) the customer. */
async function bumpReward(fs, uid, delta) {
  if (!uid) return;
  try {
    const mine = await fs.query("referrals", "uid", "EQUAL", uid, 1);
    if (mine && mine[0]) {
      await fs.patch("referrals/" + mine[0].id, {
        rewards: Math.max(0, Number(mine[0].rewards || 0) + delta),
        updatedAt: Date.now(),
      });
    }
  } catch (e) { /* best effort */ }
}

/**
 * Close an unpaid order: stock, promo use and referral reward all go back.
 * Used when Yoco can't be reached and when an unpaid checkout expires.
 */
async function releaseOrder(env, order, reason) {
  if (!order || !order.id) return;
  const fs = new Firestore(env);
  const now = Date.now();
  // Claim the order first so two releases can never both restore stock.
  const fresh = await fs.get("orders/" + order.id);
  if (!fresh || fresh.data.status !== "pending" || fresh.data.stockRestored) return;
  const tx = await fs.begin();
  const fields = {
    status: "cancelled",
    cancelledReason: reason,
    stockRestored: true,
    discountCounted: false,
    referralRewardCounted: false,
    updatedAt: now,
  };
  if (hasPromotionList(fresh.data)) fields.promotionCounted = false;
  try {
    await fs.commit(tx, [{
      update: { name: fs.docRoot + "/orders/" + order.id, fields: mapFields(fields) },
      updateMask: { fieldPaths: Object.keys(fields) },
      currentDocument: { updateTime: fresh.updateTime },
    }]);
  } catch (e) {
    return; // someone else changed it (paid / cancelled) — leave it alone
  }
  const cur = Object.assign({}, fresh.data, { id: fresh.data.id || order.id });
  // Gift lines are ordinary items with price 0, so their stock goes back too.
  await restoreStock(fs, cur);
  if (hasPromotionList(cur)) {
    if (cur.promotionCounted) await adjustPromotions(fs, cur, -1);
  } else if (cur.discountCounted && cur.discountCode) {
    await bumpDiscount(fs, cur.discountCode, -1);
  }
  if (cur.referralRewardApplied && cur.referralRewardCounted && cur.uid) await bumpReward(fs, cur.uid, +1);
  try { await fs.patch("orderStatus/" + cur.reference, { status: "cancelled", updatedAt: now }); } catch (e) { /* ignore */ }
}

/**
 * Idempotently marks an order paid, then does the bookkeeping and emails.
 *  - Already paid/fulfilled/shipped/delivered: nothing happens (no status regressions).
 *  - Expired / auto-cancelled but Yoco took the money: the order is revived and
 *    its stock re-taken; any shortfall is flagged for the admin.
 *  - Cancelled by the admin but Yoco took the money: left cancelled, flagged and
 *    the admin is alerted so they can refund or fulfil.
 */
async function settleOrderPaid(env, order, paymentId) {
  const fs = new Firestore(env);
  const id = order && order.id;
  if (!id) return { ok: false };
  const fresh = await fs.get("orders/" + id);
  if (!fresh) return { ok: false };
  const current = fresh.data;
  if (isPaidLike(current.status)) return { ok: true, status: current.status };
  const now = Date.now();

  if (current.status === "cancelled") {
    const auto = current.cancelledReason === "expired" || current.cancelledReason === "payment-unavailable";
    if (!auto) {
      if (!current.paymentReceivedWhileCancelled) {
        await fs.patch("orders/" + id, {
          paymentReceivedWhileCancelled: true,
          yocoPaymentId: paymentId || current.yocoPaymentId || null,
          paidAt: now,
          updatedAt: now,
        });
        await alertAdmin(env, "Payment received for cancelled order " + current.reference,
          "Yoco took payment for order " + current.reference + " (" + money(current.total) +
          ") after it was cancelled. Refund the customer or reopen and fulfil the order.");
      }
      return { ok: true, status: "cancelled", flagged: true };
    }
  }
  const revive = current.status === "cancelled";

  const fields = {
    status: "paid",
    paymentMethod: "yoco",
    paidAt: now,
    yocoPaymentId: paymentId || undefined,
    discountCounted: true,
    updatedAt: now,
  };
  const promoList = hasPromotionList(current);
  if (promoList && current.promotions.length) fields.promotionCounted = true;
  if (revive) {
    fields.stockRestored = false;
    fields.stockReserved = true;
    fields.revivedAfterExpiry = true;
    fields.cancelledReason = null;
  }
  const writes = [{
    update: { name: fs.docRoot + "/orders/" + id, fields: mapFields(fields) },
    updateMask: { fieldPaths: Object.keys(fields).filter(function (k) { return fields[k] !== undefined; }) },
    currentDocument: { updateTime: fresh.updateTime },
  }];
  try {
    await fs.commit(await fs.begin(), writes);
  } catch (e) {
    // Lost a race with the webhook / confirm call: fine if the winner settled it.
    const again = await fs.get("orders/" + id);
    if (again && isPaidLike(again.data.status)) return { ok: true, status: again.data.status };
    throw e;
  }

  // Only the request that won the commit above gets here, so bookkeeping runs once.
  if (promoList) {
    // Released when the checkout expired: a late payment takes the use again.
    if (current.promotions.length && !current.promotionCounted) {
      await adjustPromotions(fs, Object.assign({}, current, { id: id }), +1);
    }
  } else if (current.discountCode && !current.discountCounted && (Number(current.discountAmount) || 0) > 0) {
    await bumpDiscount(fs, current.discountCode, +1);
  }
  if (current.referralRewardApplied && !current.referralRewardCounted && current.uid) {
    await bumpReward(fs, current.uid, -1);
    try { await fs.patch("orders/" + id, { referralRewardCounted: true }); } catch (e) { /* ignore */ }
  }
  let shortfall = [];
  if (revive) {
    shortfall = await retakeStock(fs, current);
    if (shortfall.length) {
      try { await fs.patch("orders/" + id, { stockShortfall: shortfall }); } catch (e) { /* ignore */ }
    }
  }
  try {
    await fs.patch("orderStatus/" + current.reference, {
      status: "paid",
      courier: current.courier || null,
      trackingNumber: current.trackingNumber || null,
      trackingUrl: current.trackingUrl || null,
      updatedAt: now,
    });
  } catch (e) { /* ignore */ }

  // Referral bookkeeping — only ever for orders Yoco confirmed as paid.
  try {
    if (current.referralCode && !current.referralCounted) {
      const rd = await fs.get("referrals/" + current.referralCode);
      if (rd && rd.data) {
        // Count unique people, not orders: the same friend ordering twice must
        // not count twice toward the three.
        const key = String(
          current.uid || (current.customer && current.customer.email) || "",
        ).toLowerCase();
        const referees = Array.isArray(rd.data.referees)
          ? rd.data.referees.map(function (x) { return String(x).toLowerCase(); })
          : [];
        const isNewReferee = !!key && referees.indexOf(key) < 0;
        if (isNewReferee) referees.push(key);
        const unique = referees.length;
        const earned = isNewReferee && unique % 3 === 0 ? 1 : 0;
        await fs.patch("referrals/" + current.referralCode, {
          referees: referees,
          count: unique % 3,
          rewards: Number(rd.data.rewards || 0) + earned,
          lifetime: unique,
          updatedAt: now,
        });
      }
      await fs.patch("orders/" + id, { referralCounted: true });
    }
  } catch (e) { /* never block a confirmed payment */ }

  const paidOrder = Object.assign({}, current, { status: "paid", paidAt: now });
  if (emailConfigured(env) && current.customer && current.customer.email) {
    try {
      const mail = await composeEmail(env, "order-receipt", orderVars(paidOrder, SITE_URL), {
        subject: "Payment received — order " + current.reference,
        html: receiptHtml(paidOrder),
      });
      await sendEmail(env, Object.assign({
        from: FROM_ORDERS, to: current.customer.email, replyTo: ORDERS_INBOX,
      }, mail));
    } catch (e) { /* email is best-effort */ }
  }
  await alertAdmin(env,
    (revive ? "Late payment revived order " : "New paid order ") + current.reference,
    (current.customer && current.customer.name ? current.customer.name : "A customer") + " · " + money(current.total) +
      (shortfall.length ? " · STOCK SHORT: " + shortfall.join(", ") : ""),
    paidOrder);
  return { ok: true, status: "paid", revived: revive };
}

/** Push + email the shop owner. Best effort. */
async function alertAdmin(env, title, body, order) {
  try { await sendPush(env, title, body, "orders"); } catch (e) { /* ignore */ }
  if (!emailConfigured(env)) return;
  try {
    const vars = Object.assign(order ? orderVars(order, SITE_URL) : baseVars(SITE_URL), { alert: { title: title, body: body } });
    const mail = await composeEmail(env, order ? "admin-new-order" : "admin-alert", vars, {
      subject: title,
      html: order ? adminOrderHtml(order, body) : shell(`<h1 style="font-size:20px;margin:0 0 8px">${esc(title)}</h1><p style="color:#3b352f;line-height:1.6">${esc(body)}</p>`),
    });
    await sendEmail(env, Object.assign({
      from: FROM_ORDERS,
      to: ORDERS_INBOX,
      replyTo: order && order.customer && order.customer.email ? order.customer.email : ORDERS_INBOX,
    }, mail));
  } catch (e) { /* ignore */ }
}

async function handleYocoWebhook(request, env) {
  if (!env.YOCO_WEBHOOK_SECRET) return json({ error: "Webhook not configured" }, 503);
  const raw = await request.text();
  if (!(await verifyYocoWebhook(request, raw, env))) return json({ error: "Invalid signature" }, 401);

  let event;
  try { event = JSON.parse(raw); } catch { return json({ error: "Bad payload" }, 400); }
  const payload = (event && (event.payload || (event.data && event.data.object) || event.data)) || {};
  const type = String((event && event.type) || "");
  const status = String(payload.status || "");
  const paymentEvent = /payment\.(created|succeeded|completed)/i.test(type);
  if (!paymentEvent) return json({ ok: true });

  const metadata = payload.metadata || {};
  const orderId = String(metadata.orderId || metadata.order_id || "").trim();
  const checkoutId = String(payload.checkoutId || payload.checkout_id || payload.checkout?.id || "").trim();
  const paymentId = String(payload.id || payload.paymentId || payload.payment_id || "").trim();
  const amount = Number(payload.amount);
  const currency = String(payload.currency || "ZAR").toUpperCase();

  try {
    const fs = new Firestore(env);
    let orderDoc = orderId ? await fs.get("orders/" + orderId) : null;
    if (!orderDoc && checkoutId) {
      const found = await fs.query("orders", "yocoCheckoutId", "EQUAL", checkoutId, 2);
      const row = found && found[0];
      if (row && row.id) orderDoc = await fs.get("orders/" + row.id);
    }
    // Acknowledge unknown orders with 200 so a stale subscription (or another
    // Yoco product) never triggers days of retries.
    if (!orderDoc) return json({ ok: true, ignored: true });
    const order = orderDoc.data;
    if (isPaidLike(order.status)) return json({ ok: true });
    if (currency !== "ZAR") return json({ error: "Currency mismatch" }, 400);
    if (isFinite(amount) && amount > 0 && amount !== Math.round(Number(order.total) * 100)) {
      return json({ error: "Amount mismatch" }, 400);
    }
    let paid = /succeeded|completed|paid/i.test(status);
    if (!paid) paid = await verifyYocoCheckout(env, order);
    if (!paid) return json({ ok: true });

    const settled = await settleOrderPaid(env, Object.assign({}, order, { id: order.id || orderId }), paymentId);
    if (!settled.ok) return json({ ok: true, ignored: true });
    return json({ ok: true });
  } catch (e) {
    return json({ error: "Webhook processing failed" }, 500);
  }
}

async function handleLookupOrder(request, env) {
  if (!env.FIREBASE_SERVICE_ACCOUNT) return json({ error: "Order lookup is temporarily unavailable." }, 503);
  if (!rateLimit("lookup:" + clientIp(request), 20, 60000)) {
    return json({ error: "Too many lookups. Please wait a minute." }, 429);
  }
  let body;
  try { body = (await request.json()) || {}; } catch { return json({ error: "Bad request" }, 400); }
  const reference = String(body.reference || "").trim().toUpperCase().slice(0, 20);
  const email = String(body.email || "").trim().toLowerCase().slice(0, 200);
  if (!reference || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    return json({ error: "Enter your order reference and the email used on the order." }, 400);
  }
  try {
    const fs = new Firestore(env);
    const orders = await fs.query("orders", "reference", "EQUAL", reference, 5);
    const order = orders.find(function (o) {
      return String((o.customer && o.customer.email) || "").toLowerCase() === email;
    });
    if (!order) return json({ error: "No order found with that reference and email." }, 404);
    return json({
      ok: true,
      order: {
        reference: order.reference,
        status: order.status,
        total: order.total,
        createdAt: order.createdAt,
        updatedAt: order.updatedAt,
        paidAt: order.paidAt || null,
        courier: order.courier || null,
        trackingNumber: order.trackingNumber || null,
        trackingUrl: order.trackingUrl || null,
      },
    });
  } catch (e) {
    return json({ error: "Could not look up that order. Please try again." }, 500);
  }
}

function publicOrder(order) {
  return {
    id: order.id,
    reference: order.reference,
    status: order.status,
    total: order.total,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
    paidAt: order.paidAt || null,
    courier: order.courier || null,
    trackingNumber: order.trackingNumber || null,
    trackingUrl: order.trackingUrl || null,
    deliveryMethod: order.deliveryMethod || "delivery",
    paymentMethod: order.paymentMethod || "yoco",
    // The full breakdown, so the customer's order history matches their receipt.
    subtotal: order.subtotal == null ? null : Number(order.subtotal) || 0,
    deliveryFee: Number(order.deliveryFee) || 0,
    discountAmount: Number(order.discountAmount) || 0,
    discountLabel: discountLabel(order) || null,
    delivery: order.deliveryMethod === "collection" || !order.delivery ? null : {
      line1: String(order.delivery.line1 || ""), line2: String(order.delivery.line2 || ""), city: String(order.delivery.city || ""),
      province: String(order.delivery.province || ""), postalCode: String(order.delivery.postalCode || ""),
    },
    items: (order.items || []).map(function (i) {
      return {
        productId: i.productId,
        sizeKey: i.sizeKey || "",
        name: i.name,
        size: i.size || "",
        price: i.price,
        qty: i.qty,
        isGift: i.isGift === true || undefined,
        discount: Number(i.discount) > 0 ? Number(i.discount) : undefined,
      };
    }),
  };
}

// Customer order history. Verified server-side against a Firebase ID token, so
// nobody can read another customer's orders. Orders placed while signed out are
// claimed by the signed-in email (the order was created with that address).
async function handleMyOrders(request, env) {
  if (!env.FIREBASE_SERVICE_ACCOUNT) {
    return json({ error: "Order history is temporarily unavailable." }, 503);
  }
  if (!rateLimit("myorders:" + clientIp(request), 60, 60000)) {
    return json({ error: "Too many requests. Please wait a minute." }, 429);
  }
  const auth = request.headers.get("Authorization") || "";
  if (auth.indexOf("Bearer ") !== 0) return json({ error: "Please sign in to see your orders." }, 401);
  const user = await verifyIdToken(env, auth.slice(7));
  if (!user || !user.localId) return json({ error: "Please sign in again." }, 401);
  const uid = user.localId;
  const email = String(user.email || "").trim().toLowerCase();
  // Only a *verified* address may claim guest orders. Otherwise anyone could
  // register an unverified account with a stranger's email and read their orders.
  const emailTrusted = user.emailVerified === true;

  try {
    const fs = new Firestore(env);
    const rows = await fs.query("orders", "uid", "EQUAL", uid, 100);
    if (email && emailTrusted) {
      const byEmail = await fs.query("orders", "customer.email", "EQUAL", email, 100);
      for (const row of byEmail) {
        if (rows.some(function (r) { return r.id === row.id; })) continue;
        rows.push(row);
        if (!row.uid) {
          try { await fs.patch("orders/" + row.id, { uid: uid }); } catch (e) { /* best-effort claim */ }
        }
      }
    }
    const orders = rows
      .filter(function (o) { return o && o.reference; })
      .sort(function (a, b) { return Number(b.createdAt || 0) - Number(a.createdAt || 0); })
      .map(publicOrder);
    return json({ ok: true, orders: orders });
  } catch (e) {
    return json({ error: "Could not load your orders. Please try again." }, 500);
  }
}

// Called by the storefront when the customer returns from the Yoco hosted
// checkout. Verifies the checkout with Yoco before the order is marked paid,
// so a forged "?ref=..." URL can never produce a paid order.
async function handleConfirmPayment(request, env) {
  if (!env.FIREBASE_SERVICE_ACCOUNT) {
    return json({ error: "Payments are temporarily unavailable." }, 503);
  }
  if (!rateLimit("confirm:" + clientIp(request), 40, 60000)) {
    return json({ error: "Too many attempts. Please wait a minute." }, 429);
  }
  let body;
  try { body = (await request.json()) || {}; } catch { return json({ error: "Bad request" }, 400); }
  const orderId = String(body.orderId || "").trim();
  const reference = String(body.reference || "").trim().toUpperCase();
  const checkoutId = String(body.checkoutId || "").trim();
  if (!orderId && !reference && !checkoutId) return json({ error: "Missing order." }, 400);
  if ((orderId && !safeId(orderId)) || (reference && !/^[A-Z0-9-]{1,20}$/.test(reference)) || (checkoutId && !safeId(checkoutId))) {
    return json({ error: "Order not found." }, 404);
  }

  try {
    const fs = new Firestore(env);
    let doc = orderId ? await fs.get("orders/" + orderId) : null;
    // The order id (a random uuid) and the checkout id are secrets only the buyer holds; a reference is short
    // and guessable, so a lookup by reference alone must not reveal order contents.
    const holdsSecret = !!doc;
    if (!doc && reference) {
      const found = await fs.query("orders", "reference", "EQUAL", reference, 2);
      if (found && found[0]) doc = await fs.get("orders/" + found[0].id);
    }
    if (!doc && checkoutId) {
      const found = await fs.query("orders", "yocoCheckoutId", "EQUAL", checkoutId, 2);
      if (found && found[0]) doc = await fs.get("orders/" + found[0].id);
    }
    if (!doc) return json({ error: "Order not found." }, 404);
    const order = doc.data;
    // Never touch an order that is already paid or further along (no status regressions).
    if (isPaidLike(order.status)) {
      return json(holdsSecret || (checkoutId && checkoutId === order.yocoCheckoutId)
        ? { ok: true, status: order.status, order: publicOrder(order) }
        : { ok: true, status: order.status });
    }
    if (!order.yocoCheckoutId) return json({ ok: order.status !== "cancelled", status: order.status }, 200);
    if (checkoutId && checkoutId !== order.yocoCheckoutId) {
      return json({ error: "Checkout does not match this order." }, 400);
    }
    // Ask Yoco even when the order expired: a slow payer must not lose their money.
    const paid = await verifyYocoCheckout(env, order);
    if (!paid) return json({ ok: order.status !== "cancelled", status: order.status }, 200);
    const settled = await settleOrderPaid(env, order, "");
    return json({ ok: settled.status !== "cancelled", status: settled.status || "paid" });
  } catch (e) {
    return json({ error: "Could not confirm the payment yet." }, 500);
  }
}

// ---------- Promotions (shared engine: shared/promotions/engine.ts) ----------
// One discount per sale: automatic promotions apply by themselves, coupons when
// their code is entered, and the most valuable eligible one wins. Old codes in
// discounts/{CODE} are read through fromLegacyDiscount() (identical behaviour).

/** Promo codes are uppercase; anything else would only ever miss. */
function cleanCode(v) {
  return String(v || "").trim().toUpperCase().slice(0, 40);
}

function saleSize(s) {
  const sale = Number(s && s.salePrice);
  return sale > 0 && sale < Number(s.price);
}

function saleProduct(p) {
  const sale = p.salePrice;
  return sale != null && Number(sale) > 0 && Number(sale) < Number(p.price);
}

/** The engine's view of one cart line, built from the product document (never from client prices). */
function engineLine(p, productId, sizeKey, size, unitPrice, qty, isGift) {
  return {
    productId: productId,
    name: String(p.name || ""),
    sizeKey: sizeKey || null,
    size: size ? (size.size || null) : (p.size || null),
    unitPrice: unitPrice,
    qty: qty,
    gender: p.gender || null,
    category: p.category || null,
    tags: Array.isArray(p.tags) ? p.tags.map(String) : null,
    onSale: size ? saleSize(size) : saleProduct(p),
    isGift: isGift === true,
  };
}

function storeConfig(settingsDoc) {
  return Object.assign({
    deliveryEnabled: true,
    collectionEnabled: true,
    deliveryFee: 60,
    freeDeliveryThreshold: 500,
  }, settingsDoc ? settingsDoc.data : {});
}

/** Delivery fee before promotions (free over the threshold, nothing for collection). */
function baseDeliveryFee(cfg, method, subtotal) {
  let fee = method === "collection" ? 0 : Number(cfg.deliveryFee || 0);
  const threshold = cfg.freeDeliveryThreshold == null ? null : Number(cfg.freeDeliveryThreshold);
  if (method === "delivery" && threshold != null && subtotal >= threshold) fee = 0;
  return round2(Math.max(0, fee));
}

/**
 * Cart lines for a quote / code check from { productId, sizeKey, qty } items.
 * Throws httpError(400) with a shopper-facing message for a bad cart.
 */
async function readCart(fs, rawItems) {
  const lines = [];
  const products = {};
  const docs = {};
  for (const raw of rawItems) {
    const productId = String((raw && raw.productId) || "").trim();
    const qty = Math.floor(Number(raw && raw.qty));
    if (!productId || productId.indexOf("/") >= 0 || !isFinite(qty) || qty < 1 || qty > 99) {
      throw httpError(400, "One of the cart items is invalid.");
    }
    let doc = docs[productId];
    if (doc === undefined) {
      doc = await fs.get("products/" + productId);
      docs[productId] = doc;
    }
    if (!doc) throw httpError(400, "One of the items in your cart is no longer available.");
    const p = doc.data;
    const opts = p.sizes && typeof p.sizes === "object" ? p.sizes : null;
    let unit = effectivePrice(p);
    let sizeKey = null;
    let size = null;
    if (opts) {
      sizeKey = pickSizeKey(opts, raw.sizeKey);
      size = opts[sizeKey];
      if (!size || !(Number(size.price) > 0)) throw httpError(400, "One of the selected sizes is no longer available.");
      unit = sizePrice(size);
    }
    lines.push(engineLine(p, productId, sizeKey, size, unit, qty, false));
    products[productId] = { gender: p.gender || null, category: p.category || null };
  }
  return { lines: lines, products: products, docs: docs };
}

function promoFromDoc(id, data) {
  const p = Object.assign({}, data, { id: String(id) });
  if (p.code) p.code = cleanCode(p.code);
  return p;
}

/**
 * Every active promotion, plus the entered code: promoCodes/{CODE} → its
 * promotion, else the old discounts/{CODE}. Pass `tx` to read inside the
 * placement transaction (usage counts then can't race).
 */
async function loadPromotions(fs, code, tx) {
  const rows = await fs.query("promotions", "state", "EQUAL", "active", 200, tx);
  let list = rows.map(function (r) { return promoFromDoc(r.id, r); });
  let legacyDoc = null;
  if (code && !/[\/]/.test(code)) {
    const ptr = await fs.get("promoCodes/" + encodeURIComponent(code), tx);
    const pid = ptr && ptr.data && ptr.data.promotionId ? String(ptr.data.promotionId) : "";
    const pd = pid && pid.indexOf("/") < 0 ? await fs.get("promotions/" + encodeURIComponent(pid), tx) : null;
    if (pd) {
      const p = promoFromDoc(pid, pd.data);
      p.code = code;
      list = list.filter(function (x) { return x.id !== pid && !(x.method === "coupon" && x.code === code); });
      list.push(p);
    } else if (!list.some(function (x) { return x.method === "coupon" && x.code === code; })) {
      legacyDoc = await fs.get("discounts/" + encodeURIComponent(code), tx);
      if (legacyDoc) list.push(fromLegacyDiscount(Object.assign({}, legacyDoc.data, { code: code })));
    }
  }
  return { list: list, legacyDoc: legacyDoc };
}

/**
 * What the engine needs to know about the customer: the signed-in uid and/or
 * the checkout email → their orders → paid count, last paid order, and how
 * often they used each promotion (non-cancelled orders; old orders count via
 * their discountCode as legacy:CODE, exactly like the old once-per-customer
 * check). Pass `tx` to read the history inside the placement transaction.
 */
async function customerFacts(fs, uid, email, tx) {
  const mail = String(email || "").trim();
  if (!uid && !mail) return null;
  const seen = new Map();
  const add = function (rows) { for (const r of rows || []) seen.set(r.id, r); };
  if (uid) add(await fs.query("orders", "uid", "EQUAL", uid, 300, tx));
  if (mail) {
    add(await fs.query("orders", "customer.email", "EQUAL", mail, 300, tx));
    if (mail.toLowerCase() !== mail) add(await fs.query("orders", "customer.email", "EQUAL", mail.toLowerCase(), 300, tx));
  }
  let paid = 0;
  let last = 0;
  const uses = {};
  for (const o of seen.values()) {
    if (isPaidLike(o.status)) {
      paid++;
      last = Math.max(last, Number(o.paidAt || o.createdAt || 0));
    }
    if (o.status === "cancelled") continue;
    const ids = new Set();
    for (const e of Array.isArray(o.promotions) ? o.promotions : []) if (e && e.id) ids.add(String(e.id));
    if (o.discountCode) ids.add(legacyPromotionId(o.discountCode));
    for (const id of ids) uses[id] = (uses[id] || 0) + 1;
  }
  return {
    key: customerKey({ uid: uid || null, email: mail || null }),
    paidOrderCount: paid,
    lastPaidOrderAt: last || null,
    promoUses: uses,
  };
}

/**
 * Units of each promotion gift still free to give away (stock minus what the
 * cart already takes), keyed giftKey(productId, sizeKey), plus the product
 * details needed to add the gift line. `docs` caches product documents.
 */
async function giftStockFor(fs, promotions, lines, tx, docs) {
  const taken = new Map();
  for (const l of lines) {
    const k = l.productId + "|" + (l.sizeKey || "");
    taken.set(k, (taken.get(k) || 0) + l.qty);
  }
  const stock = {};
  const info = {};
  for (const p of promotions) {
    for (const g of Array.isArray(p.gifts) ? p.gifts : []) {
      if (!g || !g.productId) continue;
      const key = giftKey(g.productId, g.sizeKey);
      if (key in stock) continue;
      const pid = String(g.productId);
      let doc = docs[pid];
      if (doc === undefined) {
        try { doc = pid.indexOf("/") < 0 ? await fs.get("products/" + pid, tx) : null; } catch (e) { doc = null; }
        docs[pid] = doc;
      }
      const prod = doc && doc.data;
      if (!prod) { stock[key] = 0; continue; }
      const sizes = prod.sizes && typeof prod.sizes === "object" ? prod.sizes : null;
      let sizeKey = null;
      let size = null;
      let have;
      if (sizes) {
        sizeKey = pickSizeKey(sizes, g.sizeKey);
        size = sizes[sizeKey];
        if (!size || size.inStock === false) { stock[key] = 0; continue; }
        have = size.stockQty == null ? null : Number(size.stockQty);
      } else {
        if (prod.inStock === false) { stock[key] = 0; continue; }
        have = prod.stockQty == null ? null : Number(prod.stockQty);
      }
      const used = taken.get(pid + "|" + (sizeKey || "")) || 0;
      stock[key] = have == null ? null : Math.max(0, have - used);
      info[key] = { doc: doc, product: prod, sizeKey: sizeKey, size: size };
    }
  }
  return { stock: stock, info: info };
}

/** The signed-in customer from the request's Firebase ID token (never a typed-in email). */
async function tokenCustomer(request, env) {
  const auth = request.headers.get("Authorization") || "";
  if (auth.indexOf("Bearer ") !== 0) return null;
  const user = await verifyIdToken(env, auth.slice(7));
  if (!user) return null;
  const uid = user.localId || null;
  const email = String(user.email || "");
  return uid || email ? { uid: uid, email: email } : null;
}

/** Price a browser cart (quote / code check). Throws httpError(400) for a bad cart. */
async function priceRequest(fs, request, env, rawItems, code, method) {
  const cart = await readCart(fs, rawItems);
  const cfg = storeConfig(await fs.get("settings/store"));
  const subtotal = round2(cart.lines.reduce(function (s, l) { return s + l.unitPrice * l.qty; }, 0));
  const fee = baseDeliveryFee(cfg, method, subtotal);
  const who = await tokenCustomer(request, env);
  const promos = await loadPromotions(fs, code);
  const facts = who ? await customerFacts(fs, who.uid, who.email) : null;
  const gifts = await giftStockFor(fs, promos.list, cart.lines, null, cart.docs);
  const quote = priceCart(promos.list, cart.lines, {
    channel: "online",
    customer: facts,
    deliveryFee: fee,
    deliveryMethod: method,
    giftStock: gifts.stock,
  }, code ? [code] : []);
  return { cart: cart, quote: quote, promos: promos, fee: fee };
}

function promoRequestBody(body) {
  return {
    code: cleanCode(body.code),
    items: Array.isArray(body.items) ? body.items : [],
    method: body.deliveryMethod === "collection" ? "collection" : "delivery",
  };
}

/**
 * POST /api/quote {items:[{productId,sizeKey,qty}], code?, deliveryMethod}
 * (+ optional Bearer token). The checkout shows exactly these numbers; the
 * order is priced again, the same way, when it is placed.
 */
async function handleQuote(request, env) {
  if (!env.FIREBASE_SERVICE_ACCOUNT) {
    return json({ error: "Prices can't be checked right now." }, 503);
  }
  if (!rateLimit("quote:" + clientIp(request), 60, 60000)) {
    return json({ error: "Too many requests. Please wait a minute." }, 429);
  }
  let body;
  try { body = (await request.json()) || {}; } catch { return json({ error: "Bad request" }, 400); }
  const req = promoRequestBody(body || {});
  if (!req.items.length || req.items.length > 50) return json({ error: "Your cart is empty." }, 400);
  try {
    const fs = new Firestore(env);
    const r = await priceRequest(fs, request, env, req.items, req.code, req.method);
    const q = r.quote;
    const a = q.applied;
    const lines = r.cart.lines;
    const promo = a ? r.promos.list.find(function (p) { return p.id === a.promotionId; }) : null;
    const gifts = a ? a.gifts.map(function (g) {
      return { productId: g.productId, sizeKey: g.sizeKey || "", name: g.name, qty: g.qty, value: Number(g.value) || 0 };
    }) : [];
    const rejected = req.code ? q.rejectedCodes.find(function (x) { return x.code === req.code; }) : null;
    return json({
      ok: true,
      subtotal: q.subtotal,
      deliveryFee: q.deliveryFee,
      // Before any free-delivery promotion (to show it struck through).
      deliveryFeeBefore: r.fee,
      discount: q.discount,
      total: q.total,
      applied: a ? {
        name: a.name,
        description: (promo && promo.description) || null,
        code: a.code,
        method: a.method,
        discount: a.discount,
        deliveryWaived: a.deliveryWaived,
        freeDelivery: !!(promo && promo.freeDelivery),
        breakdown: a.breakdown,
        gifts: gifts,
      } : null,
      lineSavings: a ? a.savings.map(function (s) {
        return { productId: lines[s.line].productId, sizeKey: lines[s.line].sizeKey || "", amount: toRand(s.cents) };
      }) : [],
      gifts: gifts,
      hints: q.hints,
      codeError: rejected ? rejected.reason : undefined,
    });
  } catch (e) {
    if (e && e.status === 400) return json({ error: e.message }, 400);
    return json({ error: "Could not work out the prices. Please try again." }, 500);
  }
}

/**
 * POST /api/validate-promo — kept for storefront builds still open in browsers.
 * Same response as before ({ ok, discount, amount, products } or { error }),
 * now worked out by the engine (one discount per sale applies here too).
 */
async function handleValidatePromo(request, env) {
  if (!env.FIREBASE_SERVICE_ACCOUNT) {
    return json({ error: "Promo codes are temporarily unavailable." }, 503);
  }
  if (!rateLimit("promo:" + clientIp(request), 30, 60000)) {
    return json({ error: "Too many attempts. Please wait a minute." }, 429);
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Bad request" }, 400);
  }
  const req = promoRequestBody(body || {});
  if (!req.code) return json({ error: "Enter a code first." }, 400);
  if (!req.items.length || req.items.length > 50) return json({ error: "Your cart is empty." }, 400);

  try {
    const fs = new Firestore(env);
    const r = await priceRequest(fs, request, env, req.items, req.code, req.method);
    const q = r.quote;
    const mine = q.considered.find(function (x) { return x.code === req.code; });
    const rejected = q.rejectedCodes.find(function (x) { return x.code === req.code; });
    if (!mine || rejected) return json({ error: (rejected && rejected.reason) || "That code is not valid." }, 400);
    const promo = r.promos.list.find(function (p) { return p.id === mine.promotionId; });
    // Old codes: their public fields, as before. New promotions: a plain
    // "R x off" the older checkout can display and re-check by itself.
    const discount = r.promos.legacyDoc && promo && promo.legacy
      ? publicDiscount(Object.assign({ code: req.code }, r.promos.legacyDoc.data))
      : {
        code: req.code, active: true, type: "fixed", value: mine.discount, mechanic: "order", scope: "online",
        freeDelivery: !!(promo && promo.freeDelivery),
      };
    return json({
      ok: true,
      discount: discount,
      amount: mine.discount,
      // Lets the checkout re-check targeted codes (gender / category) locally.
      products: r.cart.products,
    });
  } catch (e) {
    if (e && e.status === 400) return json({ error: e.message }, 400);
    return json({ error: "Could not check that code. Please try again." }, 500);
  }
}

// ---------- Referrals ----------
const REF_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function referralCode() {
  let out = "";
  const buf = new Uint8Array(6);
  crypto.getRandomValues(buf);
  for (let i = 0; i < 6; i++) out += REF_ALPHABET[buf[i] % REF_ALPHABET.length];
  return "KF" + out;
}

/** The signed-in customer's referral code, created on first view. */
async function handleMyReferral(request, env) {
  if (!env.FIREBASE_SERVICE_ACCOUNT) return json({ error: "Referrals are temporarily unavailable." }, 503);
  if (!rateLimit("refme:" + clientIp(request), 30, 60000)) return json({ error: "Too many requests." }, 429);
  const auth = request.headers.get("Authorization") || "";
  if (auth.indexOf("Bearer ") !== 0) return json({ error: "Please sign in." }, 401);
  const user = await verifyIdToken(env, auth.slice(7));
  if (!user || !user.localId) return json({ error: "Please sign in again." }, 401);

  try {
    const fs = new Firestore(env);
    // Referrals unlock after the first paid order, so brand-new accounts can't
    // hand out codes (and can't be farmed for free bottles).
    const mine = await fs.query("orders", "uid", "EQUAL", user.localId, 50);
    const paidStatuses = ["paid", "fulfilled", "shipped", "delivered"];
    const hasPaid = mine.some(function (o) { return paidStatuses.indexOf(String(o.status)) >= 0; });
    if (!hasPaid) {
      return json({ ok: true, eligible: false, message: "Place your first order to join the referral programme." });
    }
    const found = await fs.query("referrals", "uid", "EQUAL", user.localId, 1);
    let doc = found && found[0];
    if (!doc) {
      let code = referralCode();
      for (let i = 0; i < 5; i++) {
        const taken = await fs.get("referrals/" + code);
        if (!taken) break;
        code = referralCode();
      }
      await fs.patch("referrals/" + code, {
        code: code,
        uid: user.localId,
        email: String(user.email || "").toLowerCase(),
        name: String(user.displayName || ""),
        count: 0,
        rewards: 0,
        lifetime: 0,
        referees: [],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      doc = { id: code, code: code, count: 0, rewards: 0, lifetime: 0 };
    }
    return json({
      ok: true,
      code: doc.code || doc.id,
      count: Number(doc.count || 0),
      rewards: Number(doc.rewards || 0),
      lifetime: Number(doc.lifetime || 0),
    });
  } catch (e) {
    return json({ error: "Could not load your referral code." }, 500);
  }
}


// ---------- Push notifications (FCM v1) ----------

async function fcmAccessToken(env) {
  const sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT);
  const now = Math.floor(Date.now() / 1000);
  const enc = function (obj) { return b64url(new TextEncoder().encode(JSON.stringify(obj))); };
  const unsigned = enc({ alg: "RS256", typ: "JWT" }) + "." + enc({
    iss: sa.client_email,
    scope: "https://www.googleapis.com/auth/firebase.messaging",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  });
  const key = await importPrivateKey(sa.private_key);
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned));
  const jwt = unsigned + "." + b64url(new Uint8Array(sig));
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=" + encodeURIComponent(jwt),
  });
  const data = await res.json().catch(function () { return {}; });
  return data.access_token || null;
}

/** Register an Android device token (admin only). */
async function handleDeviceToken(request, env) {
  if (!env.FIREBASE_SERVICE_ACCOUNT) return json({ error: "Unavailable" }, 503);
  const auth = request.headers.get("Authorization") || "";
  if (auth.indexOf("Bearer ") !== 0) return json({ error: "Sign in required" }, 401);
  const user = await verifyIdToken(env, auth.slice(7));
  if (!user || !env.ADMIN_UID || user.localId !== env.ADMIN_UID) {
    return json({ error: "Forbidden" }, 403);
  }
  let body;
  try { body = (await request.json()) || {}; } catch { return json({ error: "Bad request" }, 400); }
  const token = String(body.token || "").trim().slice(0, 400);
  if (!token) return json({ error: "Missing token" }, 400);
  try {
    await new Firestore(env).patch("devices/" + token, {
      token: token,
      platform: "android",
      updatedAt: Date.now(),
    });
    return json({ ok: true });
  } catch (e) {
    return json({ error: "Could not store the device" }, 500);
  }
}

/** Push to every registered device. Best-effort, never blocks an order. */
async function sendPush(env, title, body, channel) {
  if (!env.FIREBASE_SERVICE_ACCOUNT) return;
  try {
    const fs = new Firestore(env);
    const devices = await fs.query("devices", "platform", "EQUAL", "android", 50);
    if (!devices || !devices.length) return;
    const access = await fcmAccessToken(env);
    if (!access) return;
    await Promise.all(devices.map(function (d) {
      if (!d.token) return null;
      return fetch("https://fcm.googleapis.com/v1/projects/" + fs.project + "/messages:send", {
        method: "POST",
        headers: { Authorization: "Bearer " + access, "Content-Type": "application/json" },
        body: JSON.stringify({
          message: {
            token: d.token,
            notification: { title: title, body: body },
            android: {
              priority: "high",
              notification: {
                channel_id: channel || "orders",
                sound: channel === "inventory" ? "notification_inventory" : "notification_order",
              },
            },
          },
        }),
      }).catch(function () { return null; });
    }));
  } catch (e) { /* push is best-effort */ }
}

async function handlePlaceOrder(request, env) {
  if (!env.FIREBASE_SERVICE_ACCOUNT) {
    return json({ error: "Online ordering is temporarily unavailable. Please contact us." }, 503);
  }
  // Cheap throttle: without it a bot can create endless pending orders and lock
  // up stock (every pending order reserves inventory for 30 minutes).
  if (!rateLimit("order:" + clientIp(request), 10, 600000)) {
    return json({ error: "Too many order attempts. Please wait a few minutes." }, 429);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Bad request" }, 400);
  }

  const contact = body.contact || {};
  const delivery = body.delivery || {};
  const method = body.deliveryMethod === "collection" ? "collection" : "delivery";
  // Card (Yoco) is the only payment method — EFT is no longer accepted.
  const paymentMethod = "yoco";
  if (!env.YOCO_SECRET_KEY) {
    return json({ error: "Online payments are temporarily unavailable. Please try again shortly." }, 503);
  }
  const rawItems = Array.isArray(body.items) ? body.items : [];
  const name = String(contact.name || "").trim().slice(0, 120);
  const email = String(contact.email || "").trim().slice(0, 200);

  // Online orders need a signed-in account with a verified email (Firebase ID
  // token, checked with accounts:lookup), and the order goes to that email.
  const authHeader = request.headers.get("Authorization") || "";
  const account = authHeader.indexOf("Bearer ") === 0 ? await verifyIdToken(env, authHeader.slice(7)) : null;
  if (!account || !account.localId) {
    return json({ error: "Please sign in to place your order." }, 401);
  }
  if (account.emailVerified !== true) {
    return json({ error: "Please verify your email first. Check your inbox for the verification link." }, 403);
  }
  const accountEmail = String(account.email || "").trim();
  if (!accountEmail || accountEmail.toLowerCase() !== email.toLowerCase()) {
    return json({ error: "The order email must match your account email (" + (accountEmail || "none") + ")." }, 400);
  }
  const uid = account.localId;

  if (email && !rateLimit("orderemail:" + email.toLowerCase(), 6, 3600000)) {
    return json({ error: "Too many orders from this email in the last hour. Please contact us if this is a mistake." }, 429);
  }
  const phone = String(contact.phone || "").trim().slice(0, 40);
  const note = String(contact.note || "").trim().slice(0, 1000);

  if (!name) return json({ error: "Please enter your full name." }, 400);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json({ error: "Please enter a valid email address." }, 400);
  if (!phone) return json({ error: "Please enter a phone number." }, 400);
  if (!rawItems.length || rawItems.length > 50) return json({ error: "Your cart is empty." }, 400);
  if (method === "delivery" && (!String(delivery.line1 || "").trim() || !String(delivery.city || "").trim())) {
    return json({ error: "Please enter your delivery address." }, 400);
  }

  const items = [];
  let totalUnits = 0;
  for (const raw of rawItems) {
    if (!raw || typeof raw !== "object") return json({ error: "One of the cart items is invalid." }, 400);
    const productId = String(raw.productId || "").trim();
    const qty = Math.floor(Number(raw.qty));
    if (!safeId(productId) || !isFinite(qty) || qty < 1 || qty > 99) {
      return json({ error: "One of the cart items is invalid." }, 400);
    }
    totalUnits += qty;
    items.push({ productId: productId, sizeKey: String(raw.sizeKey || "").trim(), qty: qty });
  }

  if (totalUnits > 50) return json({ error: "That is a very large order. Please contact us to arrange it." }, 400);

  // Unpaid orders hold stock for 30 minutes, so one account may only have a couple open at a time.
  try {
    const mine = await new Firestore(env).query("orders", "uid", "EQUAL", uid, 200);
    const open = mine.filter(function (o) { return o && o.status === "pending"; }).length;
    if (open >= 2) {
      return json({ error: "You already have orders waiting for payment. Please pay for them, or wait a few minutes for them to expire, before placing another." }, 429);
    }
  } catch (e) { /* if the check fails the other limits still apply */ }

  let referral = null;
  const rawRef = String(body.referralCode || "").trim().toUpperCase().slice(0, 20);
  if (rawRef && !/^[A-Z0-9-]{1,20}$/.test(rawRef)) return json({ error: "That referral code doesn't exist." }, 400);
  if (rawRef) {
    try {
      const doc = await new Firestore(env).get("referrals/" + rawRef);
      if (!doc) return json({ error: "That referral code doesn't exist." }, 400);
      const owner = doc.data;
      const samePerson = (uid && owner.uid === uid) ||
        (email && String(owner.email || "").toLowerCase() === email.toLowerCase());
      if (samePerson) return json({ error: "You can't use your own referral code." }, 400);
      referral = { code: rawRef, ownerUid: owner.uid || null };
    } catch (e) {
      return json({ error: "Could not check that referral code." }, 500);
    }
  }

  try {
    const result = await new Firestore(env).placeOrder({
      name: name,
      email: email,
      phone: phone,
      note: note,
      delivery: delivery,
      method: method,
      paymentMethod: paymentMethod,
      items: items,
      code: String(body.discountCode || "").trim().toUpperCase().slice(0, 40),
      uid: uid,
      referralCode: referral ? referral.code : "",
      referralOwnerUid: referral ? referral.ownerUid : null,
    });
    // No "new order" push/email here: an unpaid card checkout is not an order
    // yet. The admin is alerted (and the buyer emailed) once Yoco confirms payment.
    try {
      const yoco = await startYocoCheckout(env, result.order);
      await new Firestore(env).patch("orders/" + result.order.id, {
        yocoCheckoutId: yoco.id,
        paymentMethod: "yoco",
        updatedAt: Date.now(),
      });
      result.order.yocoCheckoutId = yoco.id;
      return json({ ok: true, order: result.order, redirectUrl: yoco.redirectUrl });
    } catch (e) {
      // A 400 from Yoco is a validation message we can safely show the buyer.
      if (e && Number(e.yocoStatus) === 400) {
        let msg = "";
        try {
          const parsed = JSON.parse(e.yocoBody || "{}");
          msg = String(parsed.description || parsed.message || "").slice(0, 200);
        } catch (err) { /* ignore */ }
        if (msg) {
          await cancelNewOrder(env, result.order);
          return json({ error: msg }, 400);
        }
      }
      // Record why Yoco failed so it can be diagnosed (never shown to buyers).
      try {
        await new Firestore(env).patch("serverSecrets/yocoLastError", {
          at: Date.now(),
          orderRef: result.order.reference,
          total: Number(result.order.total) || 0,
          status: Number(e && e.status) || 0,
          yocoStatus: Number(e && e.yocoStatus) || 0,
          detail: String((e && e.yocoBody) || (e && e.message) || e).slice(0, 500),
        });
      } catch (err) { /* best effort */ }
      // Never leave a zombie order behind: release the stock and close it.
      await cancelNewOrder(env, result.order);
      return json({ error: "Card payments are temporarily unavailable. Please try again in a few minutes." }, 502);
    }
  } catch (e) {
    if (e && e.status) return json({ error: e.message }, e.status);
    return json({ error: "Sorry, we could not place your order. Please try again." }, 500);
  }
}

function b64url(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function importPrivateKey(pem) {
  const clean = String(pem || "").replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const bin = atob(clean);
  const der = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) der[i] = bin.charCodeAt(i);
  return crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
}

class Firestore {
  constructor(env) {
    this.env = env;
    this.sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT);
    this.project = env.FIREBASE_PROJECT_ID || this.sa.project_id;
    this.root = "https://firestore.googleapis.com/v1/projects/" + this.project + "/databases/(default)/documents";
    this.docRoot = "projects/" + this.project + "/databases/(default)/documents";
    this.token = null;
    this.tokenExp = 0;
    this.key = null;
  }

  async accessToken() {
    const now = Math.floor(Date.now() / 1000);
    if (this.token && now < this.tokenExp - 60) return this.token;
    if (!this.key) this.key = await importPrivateKey(this.sa.private_key);
    const enc = function (obj) { return b64url(new TextEncoder().encode(JSON.stringify(obj))); };
    const unsigned = enc({ alg: "RS256", typ: "JWT" }) + "." + enc({
      iss: this.sa.client_email,
      scope: "https://www.googleapis.com/auth/cloud-platform",
      aud: "https://oauth2.googleapis.com/token",
      iat: now,
      exp: now + 3600,
    });
    const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", this.key, new TextEncoder().encode(unsigned));
    const jwt = unsigned + "." + b64url(new Uint8Array(sig));
    const res = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=" + encodeURIComponent(jwt),
    });
    const data = await res.json().catch(function () { return {}; });
    if (!res.ok || !data.access_token) throw httpError(503, "Ordering is temporarily unavailable.");
    this.token = data.access_token;
    this.tokenExp = now + (Number(data.expires_in) || 3600);
    return this.token;
  }

  async call(path, opts) {
    const token = await this.accessToken();
    const url = path.charAt(0) === ":" ? this.root + path : this.root + "/" + path;
    const res = await fetch(url, {
      method: (opts && opts.method) || "GET",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: opts && opts.body ? JSON.stringify(opts.body) : undefined,
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
    if (!res.ok) {
      const msg = data && data.error && data.error.message ? data.error.message : "Firestore " + res.status;
      const err = new Error(msg);
      err.status = res.status;
      err.code = data && data.error ? data.error.status : "";
      throw err;
    }
    return data;
  }

  async begin() {
    const data = await this.call(":beginTransaction", { method: "POST", body: {} });
    return data.transaction;
  }

  async get(path, tx) {
    const query = tx ? "?transaction=" + encodeURIComponent(tx) : "";
    try {
      const data = await this.call(path + query);
      return { data: fromFs(data), updateTime: data.updateTime, name: data.name };
    } catch (e) {
      if (e.status === 404) return null;
      throw e;
    }
  }

  /** Commit writes, inside `tx` when given (else a plain atomic batch). */
  async commit(tx, writes) {
    return await this.call(":commit", { method: "POST", body: tx ? { transaction: tx, writes: writes } : { writes: writes } });
  }

  async idToolkit(path, body) {
    const access = await this.accessToken();
    const res = await fetch("https://identitytoolkit.googleapis.com/v1/projects/" + this.project + "/" + path, {
      method: "POST",
      headers: { Authorization: "Bear" + "er " + access, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(function () { return {}; });
    if (!res.ok) throw httpError(res.status === 400 ? 400 : 503, "Account service unavailable.");
    return data;
  }

  /** Auth records for up to 100 uids per call (emailVerified, email). */
  async getUsersByIds(uids) {
    const out = new Map();
    for (let i = 0; i < uids.length; i += 100) {
      const data = await this.idToolkit("accounts:lookup", { localId: uids.slice(i, i + 100) });
      for (const u of (data && data.users) || []) out.set(u.localId, u);
    }
    return out;
  }

  async getUserByEmail(email) {
    const data = await this.idToolkit("accounts:lookup", { email: [email] });
    return data && data.users && data.users[0] ? data.users[0] : null;
  }

  async setEmailVerified(uid) {
    await this.idToolkit("accounts:update", { localId: uid, emailVerified: true });
  }

  /** Newest accounts first (Identity Toolkit accounts:query). */
  async listUsers(limit) {
    const data = await this.idToolkit("accounts:query", { returnUserInfo: true, limit: String(limit || 500), sortBy: "CREATED_AT", order: "DESC" });
    return (data && data.userInfo) || [];
  }

  async updatePassword(uid, password) {
    await this.idToolkit("accounts:update", { localId: uid, password: password });
  }

  /** Run a simple equality query and return { id, ...fields } documents. */
  async query(collectionId, field, op, value, max = 200, tx) {
    const body = {
      structuredQuery: {
        from: [{ collectionId: collectionId }],
        where: { fieldFilter: { field: { fieldPath: field }, op: op, value: toFs(value) } },
        limit: max,
      },
    };
    if (tx) body.transaction = tx;
    const data = await this.call(":runQuery", { method: "POST", body: body });
    return (data || [])
      .filter(function (row) { return row && row.document; })
      .map(function (row) {
        const id = row.document.name.split("/").pop();
        return Object.assign({ id: id }, fromFs(row.document));
      });
  }

  /** Patch selected fields on one document. */
  async patch(path, fields) {
    const mask = Object.keys(fields)
      .map(function (f) { return "updateMask.fieldPaths=" + encodeURIComponent(f); })
      .join("&");
    await this.call(path + "?" + mask, { method: "PATCH", body: { fields: mapFields(fields) } });
  }

  async placeOrder(input) {
    let last = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const tx = await this.begin();
      try {
        return await this.placeOrderTx(tx, input);
      } catch (e) {
        last = e;
        // ABORTED / failed preconditions = another checkout changed stock or a
        // promotion count first: start again with fresh reads (limits re-checked).
        const retry = e.status === 409 || e.code === "ABORTED" || e.code === "FAILED_PRECONDITION" ||
          (e.status === 400 && /precondition|transaction/i.test(String(e.message || "")));
        if (!retry) throw e;
        await sleep(70 + attempt * 90);
      }
    }
    throw httpError(503, "The shop is busy right now — please try again.");
  }

  async placeOrderTx(tx, input) {
    const settingsDoc = await this.get("settings/store", tx);
    const settings = settingsDoc ? settingsDoc.data : {};
    const cfg = Object.assign({
      deliveryEnabled: true,
      collectionEnabled: true,
      deliveryFee: 60,
      freeDeliveryThreshold: 500,
    }, settings);

    if (cfg.storeOpen === false) {
      throw httpError(400, cfg.storeClosedMessage || "The shop is currently closed. Please check back soon.");
    }
    if (input.method === "delivery" && cfg.deliveryEnabled === false) {
      throw httpError(400, "Delivery is not available right now.");
    }
    if (input.method === "collection" && cfg.collectionEnabled === false) {
      throw httpError(400, "Collection is not available right now.");
    }

    const rows = [];
    const sizeKeys = ["size30", "size50", "size100"];
    for (const line of input.items) {
      const doc = await this.get("products/" + line.productId, tx);
      if (!doc) throw httpError(400, "One of the items in your cart is no longer available.");
      const p = doc.data;
      if (p.active !== true) throw httpError(400, (p.name || "An item") + " is no longer available.");

      const sizes = p.sizes && typeof p.sizes === "object" ? p.sizes : null;
      let sizeKey = null;
      let chosen = null;
      let unit = 0;
      let stock = null;
      let label = p.name || "An item";

      if (sizes) {
        sizeKey = pickSizeKey(sizes, line.sizeKey);
        chosen = sizes[sizeKey];
        if (!chosen || !(Number(chosen.price) > 0)) {
          throw httpError(400, label + " is not available in that size.");
        }
        label = label + " (" + (chosen.size || sizeKey) + ")";
        if (chosen.inStock === false) throw httpError(400, label + " is sold out.");
        stock = chosen.stockQty == null ? null : Number(chosen.stockQty);
        unit = sizePrice(chosen);
      } else {
        if (p.inStock === false) throw httpError(400, label + " is sold out.");
        stock = p.stockQty == null ? null : Number(p.stockQty);
        unit = effectivePrice(p);
      }

      if (stock != null && line.qty > stock) {
        throw httpError(400, stock <= 0
          ? label + " is sold out."
          : "Only " + stock + " of " + label + " left.");
      }
      if (!(unit > 0)) throw httpError(400, label + " is not available for online checkout right now.");
      rows.push({ line: line, product: p, doc: doc, sizeKey: sizeKey, size: chosen, unitPrice: unit, stock: stock, label: label });
    }

    // The same product/size can appear on several cart lines: check the TOTAL
    // asked for against stock, not each line on its own (that let 2+2 of a
    // product with 2 left through, and the stock silently clamped to 0).
    const wanted = new Map();
    for (const r of rows) {
      const key = r.line.productId + "|" + (r.sizeKey || "");
      const w = wanted.get(key) || { qty: 0, stock: r.stock, label: r.label };
      w.qty += r.line.qty;
      wanted.set(key, w);
    }
    for (const w of wanted.values()) {
      if (w.stock != null && w.qty > w.stock) {
        throw httpError(400, w.stock <= 0 ? w.label + " is sold out." : "Only " + w.stock + " of " + w.label + " left.");
      }
    }

    // Referral reward: a free 30 ml of the cheapest fragrance in the basket.
    // The reward is claimed inside this transaction (and handed back if the
    // checkout expires), so one reward can never cover several orders.
    let giftApplied = false;
    let rewardWrite = null;
    if (input.uid) {
      try {
        const mine = await this.query("referrals", "uid", "EQUAL", input.uid, 1);
        const refRow = mine && mine[0];
        const refDoc = refRow ? await this.get("referrals/" + refRow.id, tx) : null;
        if (refDoc && Number(refDoc.data.rewards || 0) > 0) {
          const ordered = rows.slice().sort(function (a, b) { return a.unitPrice - b.unitPrice; });
          for (const cand of ordered) {
            const thirty = cand.product.sizes && cand.product.sizes.size30;
            if (!thirty || thirty.inStock === false || !(Number(thirty.price) > 0)) continue;
            const taken = (wanted.get(cand.line.productId + "|size30") || { qty: 0 }).qty;
            if (thirty.stockQty != null && Number(thirty.stockQty) - taken < 1) continue;
            rewardWrite = {
              update: { name: refDoc.name, fields: { rewards: toFs(Number(refDoc.data.rewards) - 1), updatedAt: toFs(Date.now()) } },
              updateMask: { fieldPaths: ["rewards", "updatedAt"] },
              currentDocument: { updateTime: refDoc.updateTime },
            };
            rows.push({
              line: { productId: cand.line.productId, sizeKey: "size30", qty: 1 },
              product: cand.product,
              doc: cand.doc,
              sizeKey: "size30",
              size: thirty,
              unitPrice: 0,
              gift: true,
            });
            giftApplied = true;
            break;
          }
        }
      } catch (e) { /* reward is best-effort, never blocks an order */ }
    }

    // ---- Promotions: the shared engine prices the cart (one discount per sale).
    // Lines come from the product documents read above, never from the browser.
    const lines = rows.map(function (r) {
      return engineLine(r.product, r.line.productId, r.sizeKey, r.size, r.unitPrice, r.line.qty, r.gift === true);
    });
    const itemsSubtotal = round2(rows.reduce(function (sum, r) { return sum + r.unitPrice * r.line.qty; }, 0));
    const baseFee = baseDeliveryFee(cfg, input.method, itemsSubtotal);
    // Promotion definitions are read WITHOUT locking them (otherwise every order
    // would lock every active promotion and unrelated checkouts would collide).
    // Only the promotion actually applied is re-read inside the transaction
    // below, and its limit re-checked against that fresh count.
    const promos = await loadPromotions(this, input.code);
    const facts = await customerFacts(this, input.uid, input.email, tx);
    const docCache = {};
    for (const r of rows) docCache[r.line.productId] = r.doc;
    const giftInfo = await giftStockFor(this, promos.list, lines, tx, docCache);
    const quote = priceCart(promos.list, lines, {
      channel: "online",
      customer: facts,
      deliveryFee: baseFee,
      deliveryMethod: input.method,
      giftStock: giftInfo.stock,
    }, input.code ? [input.code] : []);
    if (input.code) {
      const mine = quote.considered.find(function (x) { return x.code === input.code; });
      if (!mine) throw httpError(400, "That promo code is not valid.");
      // A code that can't be used is refused. A valid code beaten by a better
      // automatic offer is not an error: the shopper simply gets the better one.
      if (!mine.ok) throw httpError(400, mine.reason || "That promo code can't be used.");
    }
    const applied = quote.applied;
    // A promotion is used (and counted) only when it actually gives something.
    const counted = !!applied && (applied.discountCents > 0 || applied.deliveryWaivedCents > 0 || applied.gifts.length > 0);
    const isLegacy = counted && String(applied.promotionId).indexOf("legacy:") === 0;
    if (counted && !isLegacy && !facts) throw httpError(400, "Please enter your email address.");

    // Free gifts: real lines at price 0 whose stock is reserved like any item.
    const savingByLine = new Map();
    if (counted) {
      for (const s of applied.savings) savingByLine.set(s.line, s.cents);
      for (const g of applied.gifts) {
        const gi = giftInfo.info[giftKey(g.productId, g.sizeKey)];
        if (!gi) continue;
        rows.push({
          line: { productId: String(g.productId), sizeKey: gi.sizeKey || "", qty: g.qty },
          product: gi.product,
          doc: gi.doc,
          sizeKey: gi.sizeKey,
          size: gi.size,
          unitPrice: 0,
          gift: true,
          promotionId: applied.promotionId,
        });
      }
    }
    // Stock check again over everything that leaves the shelf (items + gifts).
    const leaving = new Map();
    for (const r of rows) {
      const key = r.line.productId + "|" + (r.sizeKey || "");
      const have = r.size ? r.size.stockQty : r.product.stockQty;
      const w = leaving.get(key) || { qty: 0, stock: have == null ? null : Number(have) };
      w.qty += r.line.qty;
      leaving.set(key, w);
    }
    for (const w of leaving.values()) {
      if (w.stock != null && w.qty > w.stock) throw httpError(400, "Sorry, the free gift is out of stock.");
    }

    const subtotal = quote.subtotal;
    const fee = quote.deliveryFee;
    const discountAmount = quote.discount;
    const deliveryWaived = counted ? applied.deliveryWaived : 0;

    // Count the promotion use now (in this transaction) rather than on payment,
    // so a limited promotion can't be spent on several checkouts opened at once.
    // It is handed back if the checkout expires or Yoco can't be reached.
    let discountWrite = null;
    let promoDoc = null;
    let usageDoc = null;
    if (counted && isLegacy && promos.legacyDoc) {
      const fresh = await this.get("discounts/" + encodeURIComponent(input.code), tx);
      if (!fresh) throw httpError(400, "That promo code is not valid.");
      const max = fresh.data.maxUses;
      if (max != null && (Number(fresh.data.usedCount) || 0) >= Number(max)) throw httpError(400, "This code has reached its usage limit.");
      discountWrite = {
        update: { name: fresh.name, fields: { usedCount: toFs(Number(fresh.data.usedCount || 0) + 1) } },
        updateMask: { fieldPaths: ["usedCount"] },
        currentDocument: { updateTime: fresh.updateTime },
      };
    } else if (counted && !isLegacy) {
      promoDoc = await this.get("promotions/" + encodeURIComponent(applied.promotionId), tx);
      if (!promoDoc) throw httpError(400, "That offer is no longer available.");
      const lim = promoDoc.data.limits || {};
      if (promoDoc.data.state !== "active") throw httpError(400, "That offer is no longer available.");
      if (lim.totalUses != null && (Number(promoDoc.data.usedCount) || 0) >= Number(lim.totalUses)) {
        throw httpError(400, "That offer has just reached its limit. Please review your cart and try again.");
      }
      usageDoc = await this.get("promoUsage/" + encodeURIComponent(usageId(applied.promotionId, facts.key)), tx);
    }

    const total = quote.total;
    if (!(total > 0)) throw httpError(400, "The order total must be greater than zero.");
    // Yoco refuses anything under R2.00 — catch it here with a useful message
    // instead of failing later at the payment step.
    if ((input.paymentMethod || "yoco") === "yoco" && total < 2) {
      throw httpError(400, "Card payments need a total of at least R2.00. Please add another item, or contact us to arrange it.");
    }

    let reference = "KF-" + refCode(5);
    for (let i = 0; i < 5; i++) {
      const taken = await this.get("orderStatus/" + reference, tx);
      if (!taken) break;
      reference = "KF-" + refCode(5);
    }

    const orderId = crypto.randomUUID().replace(/-/g, "");
    const now = Date.now();
    const order = {
      id: orderId,
      reference: reference,
      uid: input.uid,
      customer: { name: input.name, email: input.email, phone: input.phone, note: input.note || undefined },
      delivery: cleanAddress(input.delivery),
      deliveryMethod: input.method,
      deliveryFee: fee,
      paymentMethod: "yoco",
      subtotal: subtotal,
      // Kept for every existing screen / email: the code (coupons only), the
      // money off the items and the delivery fee the promotion waived.
      discountCode: counted && applied.code ? applied.code : undefined,
      discountAmount: discountAmount > 0 ? discountAmount : undefined,
      deliveryDiscount: deliveryWaived > 0 ? deliveryWaived : undefined,
      // The one promotion applied (empty when none). Old codes appear as legacy:CODE.
      promotions: counted ? [{
        id: applied.promotionId,
        name: applied.name,
        code: applied.code || null,
        method: applied.method,
        amount: applied.discount,
        deliveryWaived: applied.deliveryWaived,
      }] : [],
      items: rows.map(function (r, i) {
        const saved = savingByLine.get(i) || 0;
        return {
          productId: r.line.productId,
          sizeKey: r.sizeKey || undefined,
          name: r.product.name,
          size: r.size ? r.size.size : (r.product.size || undefined),
          price: r.unitPrice,
          qty: r.line.qty,
          isGift: r.gift || undefined,
          // This line's share of the discount, rand.
          discount: saved > 0 ? toRand(saved) : undefined,
          promotionId: r.promotionId || undefined,
        };
      }),
      total: total,
      status: "pending",
      channel: "online",
      referralCode: input.referralCode || undefined,
      referralOwnerUid: input.referralOwnerUid || undefined,
      referralRewardApplied: giftApplied || undefined,
      // Claimed in this transaction (see rewardWrite) — not again on payment.
      referralRewardCounted: giftApplied ? true : undefined,
      referralCounted: false,
      stockReserved: true,
      stockRestored: false,
      // Promotion use is counted now (see discountWrite / promoWrites) — the
      // admin app checks discountCounted so it never counts the same order twice.
      discountCounted: counted,
      promotionCounted: counted,
      // Whose promoUsage count this order took (given back on release).
      promotionKey: counted && facts ? facts.key : undefined,
      createdAt: now,
      updatedAt: now,
      serverCreatedAt: new Date(),
    };

    const writes = [];
    const byProduct = new Map();
    for (const r of rows) {
      let entry = byProduct.get(r.line.productId);
      if (!entry) {
        entry = {
          product: r.product,
          doc: r.doc,
          sizes: r.product.sizes ? JSON.parse(JSON.stringify(r.product.sizes)) : null,
          sizeQty: {},
          legacyQty: 0,
        };
        byProduct.set(r.line.productId, entry);
      }
      if (entry.sizes && r.sizeKey) {
        entry.sizeQty[r.sizeKey] = (entry.sizeQty[r.sizeKey] || 0) + r.line.qty;
      } else {
        entry.legacyQty += r.line.qty;
      }
    }
    for (const entry of byProduct.values()) {
      if (entry.sizes) {
        let changed = false;
        for (const key of Object.keys(entry.sizeQty)) {
          const size = entry.sizes[key];
          if (!size || size.stockQty == null) continue;
          const next = Math.max(0, Number(size.stockQty) - entry.sizeQty[key]);
          size.stockQty = next;
          if (next <= 0) size.inStock = false;
          changed = true;
        }
        if (changed) {
          writes.push({
            update: { name: entry.doc.name, fields: { sizes: toFs(entry.sizes) } },
            updateMask: { fieldPaths: ["sizes"] },
            currentDocument: { updateTime: entry.doc.updateTime },
          });
        }
      } else if (entry.product.stockQty != null) {
        const nextStock = Math.max(0, Number(entry.product.stockQty) - entry.legacyQty);
        const fields = { stockQty: toFs(nextStock) };
        if (nextStock <= 0) fields.inStock = toFs(false);
        writes.push({
          update: { name: entry.doc.name, fields: fields },
          updateMask: { fieldPaths: Object.keys(fields) },
          currentDocument: { updateTime: entry.doc.updateTime },
        });
      }
    }
    writes.push({
      update: { name: this.docRoot + "/orders/" + orderId, fields: mapFields(order) },
      currentDocument: { exists: false },
    });
    writes.push({
      update: {
        name: this.docRoot + "/orderStatus/" + reference,
        fields: mapFields({ reference: reference, status: "pending", total: total, createdAt: now, updatedAt: now }),
      },
      currentDocument: { exists: false },
    });
    if (discountWrite) writes.push(discountWrite);
    if (promoDoc) {
      const pid = applied.promotionId;
      // totalUses: the engine refused it if already used up; this precondition
      // stops two orders committing on the same count.
      writes.push({
        update: { name: promoDoc.name, fields: { usedCount: toFs(Number(promoDoc.data.usedCount || 0) + 1) } },
        updateMask: { fieldPaths: ["usedCount"] },
        currentDocument: { updateTime: promoDoc.updateTime },
      });
      // One redemption per order per promotion (fixed id: a retry can't double-count).
      writes.push({
        update: {
          name: this.docRoot + "/promoRedemptions/" + redemptionId(orderId, pid),
          fields: mapFields({
            orderId: orderId,
            reference: reference,
            promotionId: pid,
            name: applied.name,
            code: applied.code || null,
            method: applied.method,
            channel: "online",
            amount: applied.discount,
            deliveryWaived: applied.deliveryWaived,
            giftValue: toRand(applied.giftValueCents),
            customerKey: facts.key,
            uid: input.uid || null,
            email: String(input.email || "").toLowerCase(),
            released: false,
            createdAt: now,
          }),
        },
        currentDocument: { exists: false },
      });
      // perCustomer: the running count for this customer (created or bumped,
      // guarded so two checkouts by the same customer can't both pass).
      const usageName = this.docRoot + "/promoUsage/" + usageId(pid, facts.key);
      const usageFields = { promotionId: pid, key: facts.key, count: (usageDoc ? Number(usageDoc.data.count || 0) : 0) + 1, updatedAt: now };
      writes.push(usageDoc ? {
        update: { name: usageName, fields: mapFields(usageFields) },
        updateMask: { fieldPaths: Object.keys(usageFields) },
        currentDocument: { updateTime: usageDoc.updateTime },
      } : {
        update: { name: usageName, fields: mapFields(usageFields) },
        currentDocument: { exists: false },
      });
    }
    if (rewardWrite && giftApplied) writes.push(rewardWrite);
    await this.commit(tx, writes);
    return { order: order, settings: cfg };
  }
}

async function handleSitemap(env) {
  if (!env.FIREBASE_SERVICE_ACCOUNT) throw new Error("not configured");
  const fs = new Firestore(env);
  const products = await fs.query("products", "active", "EQUAL", true, 500);
  const urls = [
    { loc: "https://kauafragrances.co.za/", priority: "1.0" },
    { loc: "https://kauafragrances.co.za/about", priority: "0.6" },
    { loc: "https://kauafragrances.co.za/shipping", priority: "0.6" },
    { loc: "https://kauafragrances.co.za/faq", priority: "0.6" },
    { loc: "https://kauafragrances.co.za/contact", priority: "0.6" },
    { loc: "https://kauafragrances.co.za/track", priority: "0.5" },
  ];
  for (const p of products) {
    if (!p.id) continue;
    const last = p.updatedAt ? new Date(Number(p.updatedAt)).toISOString() : null;
    urls.push({ loc: "https://kauafragrances.co.za/product/" + encodeURIComponent(p.id), priority: "0.8", lastmod: last });
  }
  const body = '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    urls.map(function (u) {
      return "  <url><loc>" + escapeXml(u.loc) + "</loc>" +
        (u.lastmod ? "<lastmod>" + u.lastmod + "</lastmod>" : "") +
        "<priority>" + u.priority + "</priority></url>";
    }).join("\n") +
    "\n</urlset>";
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "public, max-age=3600" },
  });
}

function escapeXml(s) {
  return String(s).replace(/[&<>"']/g, function (c) {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }[c];
  });
}

async function expireUnpaidOrders(env) {
  if (!env.FIREBASE_SERVICE_ACCOUNT) return;
  const fs = new Firestore(env);
  const pending = await fs.query("orders", "status", "EQUAL", "pending");
  const cutoff = Date.now() - 30 * 60 * 1000;

  for (const order of pending) {
    if (order.channel !== "online" || !order.stockReserved || order.stockRestored) continue;
    if (Number(order.createdAt || 0) > cutoff) continue;
    // Legacy EFT orders (placed before card-only checkout) may already be paid
    // by bank transfer — never auto-cancel them; the admin settles those by hand.
    if (order.paymentMethod !== "yoco") continue;
    try {
      // The customer may have paid just before the cutoff and the webhook is
      // late: ask Yoco first, and settle instead of cancelling if so.
      if (order.yocoCheckoutId && await verifyYocoCheckout(env, order)) {
        await settleOrderPaid(env, order, "");
        continue;
      }
      await releaseOrder(env, order, "expired");
    } catch (e) { /* keep going with the next order */ }
  }
}

function refCode(length) {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const buf = new Uint8Array(length);
  crypto.getRandomValues(buf);
  let out = "";
  for (let i = 0; i < length; i++) out += chars[buf[i] % chars.length];
  return out;
}

function sizePrice(s) {
  const sale = Number(s && s.salePrice);
  return sale > 0 && sale < Number(s.price) ? sale : Number(s.price) || 0;
}

function effectivePrice(p) {
  const sale = p.salePrice;
  return sale != null && Number(sale) > 0 && Number(sale) < Number(p.price) ? Number(sale) : Number(p.price) || 0;
}

function cleanAddress(a) {
  function clean(v, max) { return String(v == null ? "" : v).trim().slice(0, max); }
  return {
    line1: clean(a.line1, 120),
    line2: clean(a.line2, 120),
    city: clean(a.city, 80),
    province: clean(a.province, 80),
    postalCode: clean(a.postalCode, 20),
    country: clean(a.country, 60) || "South Africa",
  };
}

function toFs(value) {
  if (value === null || value === undefined) return { nullValue: null };
  if (typeof value === "boolean") return { booleanValue: value };
  if (typeof value === "number") {
    return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value };
  }
  if (typeof value === "string") return { stringValue: value };
  if (value instanceof Date) return { timestampValue: value.toISOString() };
  if (Array.isArray(value)) return { arrayValue: { values: value.map(toFs) } };
  if (typeof value === "object") return { mapValue: { fields: mapFields(value) } };
  return { nullValue: null };
}

function mapFields(obj) {
  const fields = {};
  for (const key of Object.keys(obj)) {
    if (obj[key] !== undefined) fields[key] = toFs(obj[key]);
  }
  return fields;
}

function fromFs(doc) {
  if (!doc || !doc.fields) return {};
  const out = {};
  for (const key of Object.keys(doc.fields)) out[key] = fromFsValue(doc.fields[key]);
  return out;
}

function fromFsValue(v) {
  if (!v) return null;
  if ("stringValue" in v) return v.stringValue;
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return Number(v.doubleValue);
  if ("booleanValue" in v) return v.booleanValue;
  if ("nullValue" in v) return null;
  if ("timestampValue" in v) return Date.parse(v.timestampValue);
  if (v.mapValue) return fromFs({ fields: v.mapValue.fields || {} });
  if (v.arrayValue) return (v.arrayValue.values || []).map(fromFsValue);
  return null;
}

// ---------- email sending + spend guard ----------
//
// EVERY email the Worker sends goes through sendEmail(). Before anything is
// handed to Amazon SES it reserves the recipients on two Firestore counters
// (counters/email-day-YYYY-MM-DD and counters/email-month-YYYY-MM, SAST) with
// one atomic increment. Over the daily or monthly limit → nothing is sent, the
// reservation is rolled back and counters/email-blocked records why. If the
// counters can't be updated at all, nothing is sent (fails closed).

const EMAIL_DAILY_DEFAULT = 300;
const EMAIL_MONTHLY_DEFAULT = 3000;
// Hard ceilings: no env value can raise the limits above these.
const EMAIL_DAILY_CEILING = 1000;
const EMAIL_MONTHLY_CEILING = 10000;

/** SES keys + region present. (The spend guard additionally needs Firestore.) */
function emailConfigured(env) {
  return sesConfigured(env);
}

function envLimit(raw, fallback, ceiling) {
  const n = Math.floor(Number(raw));
  const v = raw != null && String(raw).trim() !== "" && Number.isFinite(n) && n >= 0 ? n : fallback;
  return Math.min(v, ceiling);
}

// The limits the owner sets in the admin app (Email tab) live in serverConfig/email { daily, monthly }.
// Read at most once a minute per Worker instance. Without that doc the Worker vars apply. Either way
// the hard ceilings above always win.
let limitsCache = { at: 0, cfg: null };

async function emailLimits(env, fs) {
  let cfg = null;
  if (fs) {
    if (Date.now() - limitsCache.at < 60000) cfg = limitsCache.cfg;
    else {
      try {
        const d = await fs.get("serverConfig/email");
        cfg = d && d.data ? d.data : null;
        limitsCache = { at: Date.now(), cfg: cfg };
      } catch (e) { cfg = limitsCache.cfg; /* keep the last known value */ }
    }
  }
  return {
    daily: envLimit(cfg && cfg.daily != null ? cfg.daily : env.EMAIL_DAILY_LIMIT, EMAIL_DAILY_DEFAULT, EMAIL_DAILY_CEILING),
    monthly: envLimit(cfg && cfg.monthly != null ? cfg.monthly : env.EMAIL_MONTHLY_LIMIT, EMAIL_MONTHLY_DEFAULT, EMAIL_MONTHLY_CEILING),
    fromApp: !!(cfg && (cfg.daily != null || cfg.monthly != null)),
  };
}

/** POST /api/email/limits { daily, monthly } — admin only: set the email caps (never above the ceilings). */
async function handleEmailLimits(request, env) {
  if (!(await adminAuthorized(request, env))) return json({ error: "Forbidden" }, 403);
  if (!env.FIREBASE_SERVICE_ACCOUNT) return json({ error: "Firestore not configured" }, 503);
  let body;
  try { body = (await request.json()) || {}; } catch { return json({ error: "Bad request" }, 400); }
  const daily = Math.floor(Number(body.daily));
  const monthly = Math.floor(Number(body.monthly));
  if (!Number.isFinite(daily) || daily < 1 || daily > EMAIL_DAILY_CEILING) {
    return json({ error: "Daily limit must be between 1 and " + EMAIL_DAILY_CEILING + "." }, 400);
  }
  if (!Number.isFinite(monthly) || monthly < 1 || monthly > EMAIL_MONTHLY_CEILING) {
    return json({ error: "Monthly limit must be between 1 and " + EMAIL_MONTHLY_CEILING + "." }, 400);
  }
  if (monthly < daily) return json({ error: "The monthly limit can't be lower than the daily limit." }, 400);
  try {
    await new Firestore(env).patch("serverConfig/email", { daily: daily, monthly: monthly, updatedAt: Date.now() });
    limitsCache = { at: Date.now(), cfg: { daily: daily, monthly: monthly } };
    return json({ ok: true, dailyLimit: daily, monthlyLimit: monthly });
  } catch (e) {
    return json({ error: "Could not save the limits." }, 503);
  }
}

/** SAST (Africa/Johannesburg is UTC+2 all year, no daylight saving). */
function sastParts(ms) {
  const iso = new Date((ms == null ? Date.now() : ms) + 2 * 3600000).toISOString();
  return { day: iso.slice(0, 10), month: iso.slice(0, 7) };
}

/** Start of the next SAST day / month, in ms. */
function nextSastDay(ms) {
  return Date.parse(sastParts(ms).day + "T00:00:00+02:00") + 86400000;
}
function nextSastMonth(ms) {
  const p = sastParts(ms);
  const y = Number(p.month.slice(0, 4));
  const m = Number(p.month.slice(5, 7));
  const next = m === 12 ? (y + 1) + "-01" : y + "-" + String(m + 1).padStart(2, "0");
  return Date.parse(next + "-01T00:00:00+02:00");
}

function limitError(message, kind) {
  const e = httpError(429, message);
  e.code = "EMAIL_LIMIT";
  e.kind = kind;
  return e;
}

// Reservations made by reserveEmails(); sendEmail() only accepts these.
const emailTickets = new WeakSet();

async function recordEmailBlocked(fs, reason, kind, count) {
  try {
    await fs.patch("counters/email-blocked", { at: Date.now(), reason: reason, kind: kind, attempted: count });
  } catch (e) { /* best effort; the send is refused either way */ }
}

/** Atomically add `delta` to today's and this month's counters; returns the new totals. */
async function bumpEmailCounters(fs, delta, now) {
  const p = sastParts(now);
  const at = Date.now();
  const write = function (id, field, key) {
    return {
      update: { name: fs.docRoot + "/counters/" + id, fields: mapFields({ [field]: key, updatedAt: at }) },
      updateMask: { fieldPaths: [field, "updatedAt"] },
      updateTransforms: [{ fieldPath: "count", increment: toFs(delta) }],
    };
  };
  const res = await fs.commit(null, [write("email-day-" + p.day, "day", p.day), write("email-month-" + p.month, "month", p.month)]);
  const wr = res && res.writeResults;
  const val = function (i) {
    const t = wr && wr[i] && wr[i].transformResults && wr[i].transformResults[0];
    const n = t ? fromFsValue(t) : NaN;
    return typeof n === "number" && Number.isFinite(n) ? n : NaN;
  };
  const day = val(0);
  const month = val(1);
  if (!Number.isFinite(day) || !Number.isFinite(month)) throw new Error("counter result missing");
  return { day: day, month: month };
}

/**
 * Reserve `count` emails against the daily and monthly limits. Returns a
 * ticket for sendEmail(). Throws (status 429, code EMAIL_LIMIT) over a limit,
 * or (503) when the counters can't be updated — nothing may be sent then.
 */
async function reserveEmails(env, count, optional) {
  const n = Math.max(1, Math.floor(Number(count) || 0));
  if (!env.FIREBASE_SERVICE_ACCOUNT) {
    throw httpError(503, "Email blocked: the spend counter (Firestore) isn't configured, so nothing was sent.");
  }
  let fs = null;
  let totals;
  let limits;
  const now = Date.now();
  try {
    fs = new Firestore(env);
    limits = await emailLimits(env, fs);
    totals = await bumpEmailCounters(fs, n, now);
  } catch (e) {
    if (fs) await recordEmailBlocked(fs, "Spend counter could not be updated — email not sent.", "counter", n);
    throw httpError(503, "Email blocked: the spend counter couldn't be updated, so nothing was sent.");
  }
  let err = null;
  // Welcome and password-reset mail is optional: it may never use the last slice of the day, which is kept for receipts.
  const dailyCap = optional ? Math.max(0, limits.daily - Math.min(100, Math.ceil(limits.daily * 0.25))) : limits.daily;
  if (totals.day > dailyCap) {
    err = limitError("Daily email limit reached (" + limits.daily + "). " + (limits.daily >= EMAIL_DAILY_CEILING
      ? "That is the hard ceiling in the Worker code." : "Raise the daily limit in the admin app (Email tab) if this is expected."), "daily");
  } else if (totals.month > limits.monthly) {
    err = limitError("Monthly email limit reached (" + limits.monthly + "). " + (limits.monthly >= EMAIL_MONTHLY_CEILING
      ? "That is the hard ceiling in the Worker code." : "Raise the monthly limit in the admin app (Email tab) if this is expected."), "monthly");
  }
  if (err) {
    // Give the reservation back (if this fails the counters stay too high — the safe side).
    try { await bumpEmailCounters(fs, -n, now); } catch (e) { /* stays reserved */ }
    await recordEmailBlocked(fs, err.message, err.kind, n);
    throw err;
  }
  const ticket = { remaining: n };
  emailTickets.add(ticket);
  return ticket;
}

/** How many more emails the limits allow right now (for the newsletter pre-check). */
async function emailAllowance(env, fs) {
  const limits = await emailLimits(env, fs);
  const p = sastParts();
  const [d, m] = await Promise.all([fs.get("counters/email-day-" + p.day), fs.get("counters/email-month-" + p.month)]);
  const today = Math.max(0, Number(d && d.data.count) || 0);
  const month = Math.max(0, Number(m && m.data.count) || 0);
  return {
    limits: limits, today: today, month: month,
    dayLeft: Math.max(0, limits.daily - today), monthLeft: Math.max(0, limits.monthly - month),
  };
}

/**
 * Send one email through Amazon SES. Every email goes through here.
 * `ticket` (optional) is a reservation from reserveEmails() — a newsletter
 * run reserves its whole chunk at once; otherwise this call reserves the
 * recipients itself before anything is sent.
 */
async function sendEmail(env, { from, to, subject, html, text, replyTo, headers }, ticket, opts) {
  if (!emailConfigured(env)) throw httpError(503, "Email not configured");
  const recipients = (Array.isArray(to) ? to : [to]).filter(Boolean).length;
  if (!recipients) throw httpError(400, "No recipient");
  if (ticket && emailTickets.has(ticket) && ticket.remaining >= recipients) {
    ticket.remaining -= recipients;
  } else {
    await reserveEmails(env, recipients, !!(opts && opts.optional));
  }
  return await sendSes(env, { from: from, to: to, subject: subject, html: html, text: text, replyTo: replyTo, headers: headers });
}

/** Response for a failed send: the spend guard's own message is shown as is. */
function sendFailed(e) {
  if (e && e.code === "EMAIL_LIMIT") return json({ error: e.message }, 429);
  if (e && e.status === 503 && /^Email blocked/.test(String(e.message))) return json({ error: e.message }, 503);
  return json({ error: "Send failed" }, 502);
}

/** GET /api/email/usage — admin only: today's / this month's counts, limits, last block. */
async function handleEmailUsage(request, env) {
  if (!(await adminAuthorized(request, env))) return json({ error: "Forbidden" }, 403);
  if (!env.FIREBASE_SERVICE_ACCOUNT) return json({ error: "Firestore not configured" }, 503);
  try {
    const fs = new Firestore(env);
    const [a, b] = await Promise.all([emailAllowance(env, fs), fs.get("counters/email-blocked")]);
    return json({
      today: a.today,
      month: a.month,
      dailyLimit: a.limits.daily,
      monthlyLimit: a.limits.monthly,
      dailyCeiling: EMAIL_DAILY_CEILING,
      monthlyCeiling: EMAIL_MONTHLY_CEILING,
      configured: emailConfigured(env),
      lastBlocked: b && b.data && b.data.at
        ? { at: Number(b.data.at) || 0, reason: String(b.data.reason || ""), kind: String(b.data.kind || "") } : null,
    });
  } catch (e) {
    return json({ error: "Could not read the email counters." }, 503);
  }
}

function normalizeOrder(o) {
  if (!o || typeof o !== 'object') return null;
  const items = Array.isArray(o.items) ? o.items.slice(0, 50).map((i) => ({
    name: clip(i.name, 120), size: clip(i.size, 40), qty: Number(i.qty) || 0, price: Number(i.price) || 0,
  })) : [];
  return {
    reference: clip(o.reference, 20) || 'KF-',
    total: Number(o.total) || 0,
    items,
    delivery: o.delivery ? clip(addressLine(o.delivery), 300) : '',
  };
}

// ---------- templates ----------
// Email layout: table-based (works in Outlook, Gmail, Apple Mail, phones),
// inline styles only, hidden preheader for the inbox preview line.
const EM = {
  ink: '#141210', body: '#3b352f', muted: '#7d766c', faint: '#a39a8f',
  line: '#e9e4dc', canvas: '#f4f1ec', card: '#ffffff', accent: '#8c6b3f',
  font: "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif",
  serif: "Georgia,'Times New Roman',serif",
};

/** Bulletproof button: a padded link styled as a button (no images, no VML needed). */
const BTN = (href, label) =>
  `<a href="${href}" target="_blank" style="display:inline-block;background:${EM.ink};color:#ffffff;text-decoration:none;font-family:${EM.font};font-size:15px;font-weight:600;line-height:1;padding:16px 34px;border-radius:6px;letter-spacing:0.02em;mso-padding-alt:0">${label}</a>`;

/** Shared text styles for templates. */
const T = {
  h1: `margin:0 0 16px;font-family:${EM.serif};font-size:28px;line-height:1.25;font-weight:400;color:${EM.ink}`,
  p: `margin:0 0 16px;font-family:${EM.font};font-size:15px;line-height:1.65;color:${EM.body}`,
  small: `margin:0 0 12px;font-family:${EM.font};font-size:13px;line-height:1.6;color:${EM.muted}`,
  sign: `margin:28px 0 0;font-family:${EM.font};font-size:15px;line-height:1.6;color:${EM.body}`,
};

function shell(inner, preheader) {
  const year = new Date().getFullYear();
  const pre = preheader
    ? `<div style="display:none;max-height:0;overflow:hidden;mso-hide:all;font-size:1px;line-height:1px;color:${EM.canvas};opacity:0">${esc(preheader)}${'&#847;&zwnj;&nbsp;'.repeat(60)}</div>`
    : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light only"><meta name="supported-color-schemes" content="light"><title>Kauā Fragrances</title></head>
<body style="margin:0;padding:0;background:${EM.canvas};-webkit-text-size-adjust:100%">
${pre}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${EM.canvas}">
  <tr><td align="center" style="padding:32px 12px">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:600px">
      <tr><td align="center" style="padding:0 0 24px">
        <a href="${SITE_URL}" target="_blank" style="text-decoration:none">
          <img src="${SITE_URL}/logo-mark-208.png" width="56" height="56" alt="" style="display:block;margin:0 auto 10px;border:0;width:56px;height:56px">
          <span style="display:block;font-family:${EM.font};font-size:15px;font-weight:700;letter-spacing:6px;color:${EM.ink}">KAUĀ&nbsp;FRAGRANCES</span>
        </a>
      </td></tr>
      <tr><td style="background:${EM.card};border:1px solid ${EM.line};border-radius:10px;padding:44px 44px 40px" class="kf-card">
        ${inner}
      </td></tr>
      <tr><td align="center" style="padding:28px 24px 8px;font-family:${EM.font};font-size:12px;line-height:1.7;color:${EM.faint}">
        <p style="margin:0 0 6px;font-family:${EM.serif};font-style:italic;font-size:14px;color:${EM.muted}">One spray to last the day.</p>
        <p style="margin:0 0 6px"><a href="${SITE_URL}" target="_blank" style="color:${EM.muted};text-decoration:none">kauafragrances.co.za</a>
          &nbsp;&middot;&nbsp; <a href="mailto:hello@kauafragrances.co.za" style="color:${EM.muted};text-decoration:none">hello@kauafragrances.co.za</a></p>
        <p style="margin:0">&copy; ${year} Kauā Fragrances. All rights reserved.</p>
      </td></tr>
    </table>
  </td></tr>
</table>
<style>@media (max-width:600px){.kf-card{padding:32px 24px 28px !important;border-radius:0 !important}}</style>
</body></html>`;
}

/** Divider line inside the card. */
const HR = `<div style="height:1px;background:${EM.line};margin:28px 0;line-height:1px;font-size:1px">&nbsp;</div>`;

/** Copy name/email from the login record onto customers/{uid} when the profile lacks them. */
async function fillProfile(fs, uid, u) {
  const doc = await fs.get("customers/" + uid);
  const cur = (doc && doc.data) || {};
  const patch = {};
  if (!String(cur.name || "").trim() && String(u.displayName || "").trim()) patch.name = String(u.displayName).trim().slice(0, 120);
  if (!String(cur.email || "").trim() && u.email) patch.email = String(u.email);
  if (!cur.uid) patch.uid = uid;
  if (!Object.keys(patch).length) return false;
  patch.updatedAt = Date.now();
  await fs.patch("customers/" + uid, patch);
  return true;
}

/** POST /api/admin/backfill-profiles { uids }: admin only, fill missing names/emails from login records. */
async function handleAdminBackfillProfiles(request, env) {
  if (!(await adminAuthorized(request, env))) return json({ error: "Forbidden" }, 403);
  if (!env.FIREBASE_SERVICE_ACCOUNT) return json({ error: "Firestore not configured" }, 503);
  let body;
  try { body = (await request.json()) || {}; } catch { return json({ error: "Bad request" }, 400); }
  const uids = (Array.isArray(body.uids) ? body.uids : [])
    .map(String).filter(function (x) { return /^[A-Za-z0-9_-]{1,128}$/.test(x); }).slice(0, 300);
  if (!uids.length) return json({ ok: true, updated: 0 });
  try {
    const fs = new Firestore(env);
    const users = await fs.getUsersByIds(uids);
    let updated = 0;
    for (const uid of uids) {
      const u = users.get(uid);
      if (u && await fillProfile(fs, uid, u).catch(function () { return false; })) updated++;
    }
    return json({ ok: true, updated: updated });
  } catch (e) {
    return json({ error: "Could not update profiles." }, 502);
  }
}

function verifyHtml(name, link) {
  return shell(`
    <h1 style="${T.h1}">Confirm your email address</h1>
    <p style="${T.p}">Hi ${esc(name)},</p>
    <p style="${T.p}">Thanks for creating an account with Kauā Fragrances. Please confirm that this is your email address so we can keep your account secure and send you updates about your orders.</p>
    <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:28px 0"><tr><td>${BTN(link, 'Confirm email address')}</td></tr></table>
    <p style="${T.small}">This link expires in 24 hours. If you didn't create an account, you can safely ignore this email.</p>
    ${HR}
    <p style="${T.small}">If the button doesn't work, copy and paste this link into your browser:</p>
    <p style="margin:0;font-family:${EM.font};font-size:12px;line-height:1.6;word-break:break-all"><a href="${esc(link)}" target="_blank" style="color:${EM.accent};text-decoration:underline">${esc(link)}</a></p>`,
  'Confirm your email to finish setting up your Kauā Fragrances account.');
}

function welcomeHtml(name) {
  const row = (title, text) => `
    <tr>
      <td width="22" valign="top" style="padding:3px 12px 14px 0;font-family:${EM.font};font-size:15px;color:${EM.accent}">&#10022;</td>
      <td valign="top" style="padding:0 0 14px;font-family:${EM.font};font-size:15px;line-height:1.55;color:${EM.body}"><strong style="color:${EM.ink}">${title}</strong><br>${text}</td>
    </tr>`;
  return shell(`
    <h1 style="${T.h1}">Welcome to Kauā, ${esc(name)}</h1>
    <p style="${T.p}">We're so glad you're here. Your account is ready, and everything you need is in one place.</p>
    <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:24px 0 8px">
      ${row('Faster checkout', 'Your details are saved, so ordering takes seconds.')}
      ${row('Order tracking', 'Follow every order from mixing to your door.')}
      ${row('Saved favourites', 'Keep a list of the scents you love for later.')}
    </table>
    <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:20px 0 8px"><tr><td>${BTN(SITE_URL, 'Explore the collection')}</td></tr></table>
    ${HR}
    <p style="${T.small}">Questions about a scent, an order or delivery? Simply reply to this email and our team will help.</p>
    <p style="${T.sign}">Warm regards,<br><strong style="color:${EM.ink}">The Kauā Fragrances team</strong></p>`,
  'Your account is ready. Discover long-lasting fragrances made to last the day.');
}

function apologyHtml(name, gift) {
  const giftBlock = gift ? `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:28px 0 8px">
      <tr><td align="center" style="background:${EM.canvas};border:1px dashed ${EM.accent};border-radius:8px;padding:26px 20px">
        <p style="margin:0 0 6px;font-family:${EM.font};font-size:12px;letter-spacing:2px;text-transform:uppercase;color:${EM.muted}">A thank you for your patience</p>
        <p style="margin:0 0 12px;font-family:${EM.serif};font-size:30px;line-height:1.2;color:${EM.ink}">${gift.pct}% off your next order</p>
        <p style="margin:0 0 10px;font-family:'Courier New',Courier,monospace;font-size:24px;font-weight:700;letter-spacing:4px;color:${EM.ink}">${esc(gift.code)}</p>
        <p style="margin:0;font-family:${EM.font};font-size:12px;line-height:1.6;color:${EM.muted}">Enter the code at checkout. One use, valid until ${esc(gift.expires)}.</p>
      </td></tr>
    </table>` : '';
  return shell(`
    <h1 style="${T.h1}">We're sorry, and your account is ready</h1>
    <p style="${T.p}">Hi ${esc(name)},</p>
    <p style="${T.p}">We owe you an apology. The verification email we sent when you signed up was missing its confirmation link, so you weren't able to finish setting up your account. That's on us, and we're sorry for the frustration.</p>
    <p style="${T.p}">We've fixed the problem and verified your account for you. There's nothing more you need to do: you can sign in and shop right away.</p>
    ${giftBlock}
    <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:24px 0"><tr><td>${BTN(SITE_URL, gift ? 'Shop with ' + gift.pct + '% off' : 'Start shopping')}</td></tr></table>
    ${HR}
    <p style="${T.small}">If anything still isn't working, simply reply to this email and we'll sort it out personally.</p>
    <p style="${T.sign}">Kind regards,<br><strong style="color:${EM.ink}">The Kauā Fragrances team</strong></p>`,
  gift ? `Sorry about the missing link. Your account is verified, and here's ${gift.pct}% off to say thanks.` : "Sorry about the missing link. We've verified your account for you.");
}

function restockHtml(product) {
  return shell(`
    <h1 style="font-size:22px;margin:0 0 10px">It's back 🖤</h1>
    <p style="line-height:1.6;color:#3b352f"><strong>${esc(product)}</strong> is back in stock at Kauā Fragrances.
      These move fast — grab yours before it's gone.</p>
    <p style="margin-top:20px">${BTN(SITE_URL, 'Shop now')}</p>`);
}

function statusHtml(name, reference, status, total, courier, trackingNumber, trackingUrl) {
  const trackBlock = (courier || trackingNumber || trackingUrl)
    ? `<div style="background:#f7f5f1;border-radius:12px;padding:14px 18px;margin:16px 0;font-size:14px;color:#3b352f">
        <div style="font-weight:800;text-transform:uppercase;letter-spacing:0.05em;font-size:11px;color:#7d766c;margin-bottom:6px">Delivery</div>
        ${courier ? `<div><strong>Courier:</strong> ${esc(courier)}</div>` : ''}
        ${trackingNumber ? `<div><strong>Tracking:</strong> ${esc(trackingNumber)}</div>` : ''}
        ${safeUrl(trackingUrl) ? `<div style="margin-top:6px"><a href="${esc(safeUrl(trackingUrl))}" style="color:#7a4a2b;font-weight:700">Track your parcel &rarr;</a></div>` : ''}
      </div>` : '';
  if (status === 'paid') {
    return shell(`
      <h1 style="font-size:22px;margin:0 0 8px">Payment received ✓</h1>
      <p style="line-height:1.6;color:#3b352f">Thanks, ${esc(name)} — we've received your payment for order
        <strong>${esc(reference)}</strong>${total ? ` (${money(total)})` : ''}. We're getting it ready and will let you know when it's on its way.</p>
      ${trackBlock}
      <p style="margin-top:18px">${BTN(SITE_URL + '/track', 'Track order')}</p>`);
  }
  if (status === 'packed') {
    return shell(`
      <h1 style="font-size:22px;margin:0 0 8px">Your order is packed and ready</h1>
      <p style="line-height:1.6;color:#3b352f">Hi ${esc(name)},</p>
      <p style="line-height:1.6;color:#3b352f">Your order <strong>${esc(reference)}</strong> has been packed and is now awaiting collection by our courier.</p>
      <p style="line-height:1.6;color:#3b352f"><strong>What happens next?</strong> As soon as the courier collects your parcel, we'll send you a dispatch confirmation with your tracking number, so you can follow its progress all the way to your door.</p>
      <p style="line-height:1.6;color:#3b352f">Thank you for shopping with Kauā Fragrances. If you have any questions, simply reply to this email and we will be happy to help.</p>
      <p style="margin-top:18px">${BTN(SITE_URL + '/track', 'View order status')}</p>`);
  }
  if (status === 'delivered') {
    return shell(`
      <h1 style="font-size:22px;margin:0 0 8px">Delivered 🖤</h1>
      <p style="line-height:1.6;color:#3b352f">Good news, ${esc(name)} — order <strong>${esc(reference)}</strong> has been delivered.
        We hope you love it. One spray to last the day.</p>
      ${trackBlock}
      <p style="margin-top:18px">${BTN(SITE_URL + '/track', 'View order')}</p>`);
  }
  return shell(`
    <h1 style="font-size:22px;margin:0 0 8px">Your order is on its way 🖤</h1>
    <p style="line-height:1.6;color:#3b352f">Good news, ${esc(name)} — order <strong>${esc(reference)}</strong> has been dispatched.
      Thank you for choosing Kauā Fragrances. One spray to last the day.</p>
    ${trackBlock}
    <p style="margin-top:18px">${BTN(SITE_URL + '/track', 'Track order')}</p>`);
}

function resetHtml(link) {
  return shell(`
    <h1 style="font-size:22px;margin:0 0 10px">Reset your password</h1>
    <p style="line-height:1.6;color:#3b352f">We received a request to reset the password for your Kauā Fragrances account.
      Click the button below to choose a new password. This link expires in 30 minutes and can only be used once.</p>
    <p style="margin:20px 0">${BTN(link, 'Choose a new password')}</p>
    <p style="line-height:1.6;color:#7d766c;font-size:13px">If you didn't request this, you can ignore this email — your password won't change.</p>`);
}


function itemsTableHtml(order) {
  const rows = (order.items || []).map((i) =>
    `<tr><td style="padding:8px 0;border-bottom:1px solid #eee;font-size:14px">${Number(i.qty) || 0} × ${esc(i.name)}${i.size ? ` <span style="color:#7d766c">(${esc(i.size)})</span>` : ''}${i.isGift ? ' <span style="color:#7d766c">— gift</span>' : ''}</td>
     <td style="padding:8px 0;border-bottom:1px solid #eee;text-align:right;font-size:14px">${i.isGift ? 'Free' : money(i.price * i.qty)}</td></tr>`).join('');
  const line = (k, v) => `<tr><td style="padding:4px 0;color:#7d766c;font-size:13px">${k}</td><td style="padding:4px 0;text-align:right;font-size:13px">${v}</td></tr>`;
  return `<table style="width:100%;border-collapse:collapse;margin:14px 0">${rows}
    ${order.subtotal != null ? line('Subtotal', money(order.subtotal)) : ''}
    ${order.discountAmount ? line('Discount' + (discountLabel(order) ? ' (' + esc(discountLabel(order)) + ')' : ''), '−' + money(order.discountAmount)) : ''}
    ${line(order.deliveryMethod === 'collection' ? 'Collection' : 'Delivery', (Number(order.deliveryFee) || 0) === 0 ? 'Free' : money(order.deliveryFee))}
    <tr><td style="padding:12px 0;font-weight:800">Total paid</td><td style="padding:12px 0;text-align:right;font-weight:800">${money(order.total)}</td></tr></table>`;
}

/** Customer receipt, sent once Yoco has confirmed the card payment. */
function receiptHtml(order) {
  const name = order.customer && order.customer.name ? order.customer.name : 'there';
  const dest = order.deliveryMethod === 'collection' ? 'Collection' : addressLine(order.delivery || {});
  return shell(`
    <h1 style="font-size:23px;margin:0 0 6px">Payment received ✓</h1>
    <p style="line-height:1.6;color:#3b352f;margin:0 0 16px">Thank you, ${esc(name)} — your card payment went through and your order is confirmed.</p>
    <div style="text-align:center;border:2px dashed #141210;border-radius:12px;padding:14px;margin:0 0 6px">
      <div style="font-size:12px;color:#7d766c;text-transform:uppercase;letter-spacing:0.08em">Order reference</div>
      <div style="font-size:26px;font-weight:800;letter-spacing:3px;margin-top:4px">${esc(order.reference)}</div>
    </div>
    ${itemsTableHtml(order)}
    ${dest ? `<p style="color:#3b352f;font-size:14px;margin:0 0 4px"><strong>${order.deliveryMethod === 'collection' ? 'Collection' : 'Deliver to'}:</strong> ${esc(dest)}</p>` : ''}
    <p style="line-height:1.6;color:#3b352f">We'll get it mixed, packed and on its way — you'll get an email at each step. Questions? Just reply to this email.</p>
    <p style="margin-top:18px">${BTN(SITE_URL + '/track', 'Track order')}</p>`);
}

/** Order notification for the shop inbox. */
function adminOrderHtml(order, headline) {
  const c = order.customer || {};
  const dest = order.deliveryMethod === 'collection' ? 'Collection' : addressLine(order.delivery || {});
  return shell(`
    <h1 style="font-size:20px;margin:0 0 8px">Order ${esc(order.reference)}</h1>
    ${headline ? `<p style="color:#3b352f;margin:0 0 10px">${esc(headline)}</p>` : ''}
    <p style="color:#3b352f"><strong>${esc(c.name || '')}</strong> — ${esc(c.email || '')}${c.phone ? ` · ${esc(String(c.phone))}` : ''}</p>
    ${itemsTableHtml(order)}
    ${dest ? `<p style="color:#7d766c;font-size:14px"><strong>${order.deliveryMethod === 'collection' ? 'Collection' : 'Deliver to'}:</strong> ${esc(dest)}</p>` : ''}
    ${c.note ? `<p style="color:#7d766c;font-size:14px"><strong>Note:</strong> ${esc(c.note)}</p>` : ''}
    <p style="color:#7d766c;font-size:13px">Paid by card (Yoco).</p>`);
}

// ---------- editable templates (emailTemplates/{key}) ----------
// Rendered with shared/email/render.ts, the same code as the admin preview.
// The built-in HTML above stays as the fallback, so an email never breaks
// because a template is missing, invalid or Firestore is unreachable.

const HELLO_EMAILS = ["welcome", "restock", "password-reset"];
const SAMPLE_KEYS = ["customer", "order", "tracking", "product", "reset", "alert"];
const UNSUBSCRIBE_PATH = "/api/newsletter/unsubscribe";

/**
 * The saved template for `key`, rendered with `vars`; else `fallback`
 * ({ subject, html } — today's built-in email). `vars` may be a (async)
 * function so extra lookups only run when a template is actually used.
 */
async function composeEmail(env, key, vars, fallback) {
  if (!env.FIREBASE_SERVICE_ACCOUNT) return fallback;
  try {
    const fs = new Firestore(env);
    const doc = await fs.get("emailTemplates/" + key);
    const tpl = doc ? normalizeTemplate(doc.data) : null;
    if (!tpl) return fallback;
    const data = typeof vars === "function" ? await vars() : vars;
    const r = renderEmail(tpl, data, { brand: await emailBrand(fs) });
    return { subject: r.subject, html: r.html, text: r.text };
  } catch (e) {
    return fallback;
  }
}

/** Shop-wide email brand (emailTemplates/_brand → { brand: {...} }). */
async function emailBrand(fs) {
  try {
    const b = await fs.get("emailTemplates/_brand");
    return b && b.data ? (b.data.brand || null) : null;
  } catch (e) {
    return null;
  }
}

/** Product card for the restock email (image, price, link when we know the id). */
async function restockCard(env, productId, name) {
  const id = String(productId || "");
  if (id && /^[A-Za-z0-9_-]{1,80}$/.test(id)) {
    try {
      const doc = await new Firestore(env).get("products/" + id);
      if (doc) return productCard(Object.assign({ id: id }, doc.data), SITE_URL);
    } catch (e) { /* fall through */ }
  }
  return { name: name, price: "", imageUrl: "", url: SITE_URL };
}

/** The stored order behind a status email (items, totals), with the given tracking. */
async function statusOrder(env, given) {
  try {
    const rows = await new Firestore(env).query("orders", "reference", "EQUAL", given.reference, 3);
    const email = String(given.customer.email || "").toLowerCase();
    const o = rows.find(function (r) {
      return r && r.customer && String(r.customer.email || "").toLowerCase() === email;
    });
    if (o) {
      return Object.assign({}, o, {
        status: given.status,
        courier: given.courier || o.courier || "",
        trackingNumber: given.trackingNumber || o.trackingNumber || "",
        trackingUrl: given.trackingUrl || o.trackingUrl || "",
      });
    }
  } catch (e) { /* use what the app sent */ }
  return given;
}

/**
 * POST /api/email/test — admin only. Sends one email with sample data to `to`.
 * { key, template?, sampleData?, to } for a system email (template = the
 * unsaved editor content), or { kind: "newsletter", template | newsletterId, to }.
 */
async function handleEmailTest(request, env) {
  if (!emailConfigured(env)) return json({ error: "Email not configured" }, 503);
  if (!(await adminAuthorized(request, env))) return json({ error: "Forbidden" }, 403);
  if (!rateLimit("emailtest:" + clientIp(request), 30, 3600000)) {
    return json({ error: "Too many test emails. Try again later." }, 429);
  }
  let body;
  try { body = (await request.json()) || {}; } catch { return json({ error: "Bad request" }, 400); }
  const to = String(body.to || "").trim();
  if (to.length > 200 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) return json({ error: "Invalid recipient" }, 400);
  const newsletter = body.kind === "newsletter";
  const key = String(body.key || "");
  if (!newsletter && !templateInfo(key)) return json({ error: "Unknown email" }, 400);
  const fs = env.FIREBASE_SERVICE_ACCOUNT ? new Firestore(env) : null;

  let tpl = null;
  try {
    if (body.template) {
      tpl = normalizeTemplate(body.template);
      if (!tpl) return json({ error: "Add a subject and at least one block first." }, 400);
    } else if (newsletter) {
      const id = String(body.newsletterId || "");
      if (fs && /^[A-Za-z0-9_-]{1,80}$/.test(id)) {
        const d = await fs.get("newsletters/" + id);
        tpl = d ? normalizeTemplate(d.data) : null;
      }
      if (!tpl) return json({ error: "Newsletter not found" }, 404);
    } else {
      if (fs) {
        try {
          const d = await fs.get("emailTemplates/" + key);
          tpl = d ? normalizeTemplate(d.data) : null;
        } catch (e) { tpl = null; }
      }
      tpl = tpl || defaultTemplate(key);
    }
  } catch (e) {
    return json({ error: "Could not load the email." }, 503);
  }

  const vars = sampleVars(newsletter ? "newsletter" : key, SITE_URL);
  const sample = body.sampleData && typeof body.sampleData === "object" ? body.sampleData : {};
  for (const k of SAMPLE_KEYS) {
    if (sample[k] && typeof sample[k] === "object" && !Array.isArray(sample[k])) vars[k] = sample[k];
  }
  const r = renderEmail(tpl, vars, {
    brand: fs ? await emailBrand(fs) : null,
    unsubscribeUrl: newsletter ? SITE_URL + UNSUBSCRIBE_PATH + "?t=test" : undefined,
  });
  try {
    await sendEmail(env, {
      from: newsletter || HELLO_EMAILS.indexOf(key) >= 0 ? FROM_HELLO : FROM_ORDERS,
      to: to,
      replyTo: newsletter || HELLO_EMAILS.indexOf(key) >= 0 ? "hello@kauafragrances.co.za" : ORDERS_INBOX,
      subject: "[Test] " + r.subject,
      html: r.html,
      text: r.text,
    });
  } catch (e) {
    return sendFailed(e);
  }
  return json({ ok: true, subject: r.subject });
}

// ---------- newsletters (newsletters/{id}) ----------

async function hmacB64url(secret, message) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return b64url(new Uint8Array(sig));
}

/** Personal unsubscribe token: base64url(uid) "." HMAC(NEWSLETTER_SECRET). Fails closed. */
async function unsubscribeToken(env, uid) {
  if (!env.NEWSLETTER_SECRET) throw httpError(503, "Newsletter secret missing.");
  return b64url(new TextEncoder().encode(uid)) + "." + (await hmacB64url(env.NEWSLETTER_SECRET, "unsubscribe:v1:" + uid));
}

/** The customer uid in a valid token, else null. */
async function verifyUnsubscribeToken(env, token) {
  if (!env.NEWSLETTER_SECRET) return null;
  const m = /^([A-Za-z0-9_-]{1,200})\.([A-Za-z0-9_-]{43})$/.exec(String(token || ""));
  if (!m) return null;
  let uid = "";
  try {
    const b64 = m[1].replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(b64 + "===".slice((b64.length + 3) % 4));
    uid = new TextDecoder().decode(Uint8Array.from(bin, function (c) { return c.charCodeAt(0); }));
  } catch (e) {
    return null;
  }
  if (!/^[A-Za-z0-9_@+.-]{1,128}$/.test(uid) || uid === "." || uid === "..") return null;
  const want = await hmacB64url(env.NEWSLETTER_SECRET, "unsubscribe:v1:" + uid);
  return safeEqual(want, m[2]) ? uid : null;
}

const MAX_PICKED = 500;

/**
 * Customers the admin picked by hand (newsletters/{id}.audience === "selected").
 * Each is mailed at the email on their own account (never an address typed into a profile),
 * one email per address. Names come from what the admin app stored with the pick.
 */
async function pickedAudience(fs, nl, max) {
  const picked = Array.isArray(nl.pickedRecipients) ? nl.pickedRecipients.slice(0, max || MAX_PICKED) : [];
  const want = [];
  const seenUid = new Set();
  for (const p of picked) {
    const uid = String((p && p.uid) || "");
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid) || seenUid.has(uid)) continue;
    seenUid.add(uid);
    want.push({ uid: uid, name: String((p && p.name) || "").trim().slice(0, 80) });
  }
  if (!want.length) return [];
  const users = await fs.getUsersByIds(want.map(function (r) { return r.uid; }));
  const out = [];
  const taken = new Set();
  for (const r of want) {
    const u = users.get(r.uid);
    const email = u && !u.disabled ? String(u.email || "").trim().toLowerCase() : "";
    if (!email || email.length > 200 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || taken.has(email)) continue;
    taken.add(email);
    out.push({ uid: r.uid, email: email, name: r.name || String(u.displayName || "").trim().slice(0, 80) });
  }
  return out;
}

/**
 * Every customer with an account (custom emails "to everyone", e.g. an apology or a notice): each is
 * mailed at the email on their own account, once per address. Profiles without an account are skipped.
 */
async function allCustomersAudience(fs) {
  const want = [];
  const page = 500;
  for (let offset = 0; offset < 50000; offset += page) {
    const data = await fs.call(":runQuery", { method: "POST", body: { structuredQuery: {
      from: [{ collectionId: "customers" }],
      orderBy: [{ field: { fieldPath: "__name__" }, direction: "ASCENDING" }],
      offset: offset, limit: page,
    } } });
    const rows = (data || []).filter(function (row) { return row && row.document; });
    for (const row of rows) {
      const uid = row.document.name.split("/").pop();
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid)) continue;
      const c = fromFs(row.document) || {};
      want.push({ uid: uid, name: String(c.name || "").trim().slice(0, 80) });
    }
    if (rows.length < page) break;
  }
  return await pickedAudience(fs, { pickedRecipients: want }, 50000);
}

/** Who a newsletter goes to: the customers picked for it, every customer, else everyone who opted in. */
async function newsletterAudience(fs, nl) {
  if (nl && nl.audience === "selected") return await pickedAudience(fs, nl);
  if (nl && nl.audience === "all") return await allCustomersAudience(fs);
  return await subscriberAudience(fs);
}

/** Customers who opted in (customers/{uid}.newsletter === true), one per email. */
async function subscriberAudience(fs) {
  const out = [];
  const seen = new Set();
  const page = 500;
  for (let offset = 0; offset < 50000; offset += page) {
    const data = await fs.call(":runQuery", { method: "POST", body: { structuredQuery: {
      from: [{ collectionId: "customers" }],
      where: { fieldFilter: { field: { fieldPath: "newsletter" }, op: "EQUAL", value: { booleanValue: true } } },
      orderBy: [{ field: { fieldPath: "__name__" }, direction: "ASCENDING" }],
      offset: offset,
      limit: page,
    } } });
    const rows = (data || []).filter(function (row) { return row && row.document; });
    for (const row of rows) {
      const c = fromFs(row.document);
      if (!c || c.newsletter !== true) continue; // never mail anyone who hasn't opted in
      const email = String(c.email || "").trim().toLowerCase();
      if (email.length > 200 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || seen.has(email)) continue;
      seen.add(email);
      out.push({ uid: row.document.name.split("/").pop(), email: email, name: String(c.name || "").trim().slice(0, 80) });
    }
    if (rows.length < page) break;
  }
  // A profile can claim any address, and Firebase lets anyone sign up with an address they do not own.
  // So only mail accounts whose email is VERIFIED, and only at the address on the account itself.
  const users = await fs.getUsersByIds(out.map(function (r) { return r.uid; }));
  const verified = [];
  const taken = new Set();
  for (const r of out) {
    const u = users.get(r.uid);
    const own = u && u.emailVerified === true ? String(u.email || "").trim().toLowerCase() : "";
    if (!own || own !== r.email || taken.has(own)) continue;
    taken.add(own);
    verified.push(r);
  }
  return verified;
}

/**
 * Newsletters go out one email at a time (no batch API), at most
 * NEWSLETTER_PER_RUN per Worker invocation (default 40, hard max 200) and at
 * most 5 per second, so every run stays inside the Worker's subrequest limit.
 * Progress lives on the newsletter doc: subscribers are sent in uid order and
 * `sendCursor` is the last uid handled, with `stats.sent/failed`. The status
 * stays "sending" until everyone is done, then "sent". A run holds a lease
 * (`sendLeaseUntil`, claimed with the doc's updateTime precondition) so two
 * runs can never mail the same people; the cron picks up any "sending"
 * newsletter whose lease has expired.
 */
const NEWSLETTER_PER_RUN_DEFAULT = 40;
const NEWSLETTER_PER_RUN_MAX = 200;
const NEWSLETTER_GAP_MS = 200;               // at most 5 emails per second
const NEWSLETTER_LEASE_MS = 3 * 60 * 1000;   // a run of 200 takes about 40 s
const NEWSLETTER_FAIL_STREAK = 3;            // stop a run after this many failures in a row
const NEWSLETTER_SAVE_EVERY = 10;            // save the cursor this often during a run

function newsletterPerRun(env) {
  return Math.max(1, envLimit(env.NEWSLETTER_PER_RUN, NEWSLETTER_PER_RUN_DEFAULT, NEWSLETTER_PER_RUN_MAX));
}

/**
 * Start sending newsletters/{id}: refuses when the list is bigger than what
 * the monthly email limit still allows, claims the doc (status "sending",
 * guarded by its updateTime) and sends the first run.
 */
async function startNewsletter(env, id, scheduledRun) {
  const fs = new Firestore(env);
  const doc = await fs.get("newsletters/" + id);
  if (!doc) throw httpError(404, "Newsletter not found.");
  const nl = doc.data;
  if (nl.status === "sent") throw httpError(409, "This newsletter has already been sent.");
  if (nl.status === "sending") throw httpError(409, "This newsletter is already being sent.");
  if (scheduledRun && nl.status !== "scheduled") return null;
  const tpl = normalizeTemplate(nl);
  if (!tpl) throw httpError(400, "Add a subject and at least one block first.");

  let audience;
  try {
    audience = await newsletterAudience(fs, nl);
  } catch (e) {
    throw httpError(503, "Could not load the subscriber list. Nothing was sent.");
  }
  if (!audience.length) {
    if (nl.status === "scheduled") {
      await fs.patch("newsletters/" + id, { status: "draft", recipients: 0, updatedAt: Date.now() }).catch(function () {});
    }
    throw httpError(400, nl.audience === "selected" || nl.audience === "all"
      ? "None of those customers has an account email we can send to. Nothing was sent."
      : "There are no subscribers yet. Nothing was sent.");
  }

  let allow;
  try {
    allow = await emailAllowance(env, fs);
  } catch (e) {
    throw httpError(503, "Could not read the email counters. Nothing was sent.");
  }
  if (audience.length > allow.monthLeft) {
    const msg = "Not sent: " + audience.length + " subscribers, but only " + allow.monthLeft + " emails are left this month (" +
      allow.month + " of " + allow.limits.monthly + " used). Raise the monthly limit in the admin app (Email tab) or wait until next month.";
    await recordEmailBlocked(fs, msg, "monthly", audience.length);
    await fs.patch("newsletters/" + id, { status: "draft", sendNote: msg, updatedAt: Date.now() }).catch(function () {});
    throw limitError(msg, "monthly");
  }

  const now = Date.now();
  const stats = { sent: 0, failed: 0 };
  const claim = {
    status: "sending", sendStartedAt: now, sendCursor: "", stats: stats, sendErrors: [], recipients: audience.length,
    sendLeaseUntil: now + NEWSLETTER_LEASE_MS, perRun: newsletterPerRun(env), sendNote: "", updatedAt: now,
  };
  try {
    await fs.commit(null, [{
      update: { name: fs.docRoot + "/newsletters/" + id, fields: mapFields(claim) },
      updateMask: { fieldPaths: Object.keys(claim) },
      currentDocument: { updateTime: doc.updateTime },
    }]);
  } catch (e) {
    throw httpError(409, "This newsletter is already being sent.");
  }
  return await runNewsletter(env, fs, id, tpl, audience, {
    cursor: "", stats: stats, errors: [], leaseUntil: claim.sendLeaseUntil, first: true,
  });
}

/** Continue a "sending" newsletter whose lease has expired (cron). Null when there's nothing to do. */
async function continueNewsletter(env, fs, id) {
  const doc = await fs.get("newsletters/" + id);
  if (!doc) return null;
  const nl = doc.data;
  // Only newsletters started by this code (they carry a cursor) are ever continued.
  if (nl.status !== "sending" || typeof nl.sendCursor !== "string") return null;
  if ((Number(nl.sendLeaseUntil) || 0) > Date.now()) return null; // another run holds it, or it's paused
  const now = Date.now();
  const leaseUntil = now + NEWSLETTER_LEASE_MS;
  try {
    await fs.commit(null, [{
      update: { name: fs.docRoot + "/newsletters/" + id, fields: mapFields({ sendLeaseUntil: leaseUntil, updatedAt: now }) },
      updateMask: { fieldPaths: ["sendLeaseUntil", "updatedAt"] },
      currentDocument: { updateTime: doc.updateTime },
    }]);
  } catch (e) {
    return null; // another run claimed it first
  }
  const tpl = normalizeTemplate(nl);
  if (!tpl) {
    await fs.patch("newsletters/" + id, { sendLeaseUntil: now + 60 * 60 * 1000, sendNote: "Paused: the newsletter content is invalid.", updatedAt: now });
    return null;
  }
  let audience;
  try {
    audience = await newsletterAudience(fs, nl);
  } catch (e) {
    return null; // the lease runs out and the next cron tries again
  }
  const stats = { sent: Number(nl.stats && nl.stats.sent) || 0, failed: Number(nl.stats && nl.stats.failed) || 0 };
  return await runNewsletter(env, fs, id, tpl, audience, {
    cursor: nl.sendCursor, stats: stats, errors: Array.isArray(nl.sendErrors) ? nl.sendErrors.slice(0, 10) : [],
    leaseUntil: leaseUntil, first: false,
  });
}

/** One run: up to NEWSLETTER_PER_RUN subscribers after the cursor, then save progress. */
async function runNewsletter(env, fs, id, tpl, audience, state) {
  const path = "newsletters/" + id;
  const stats = state.stats;
  const errors = state.errors;
  let cursor = state.cursor;
  const rest = audience.slice()
    .sort(function (a, b) { return a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0; })
    .filter(function (c) { return c.uid > cursor; });
  const total = stats.sent + stats.failed + rest.length;

  const finish = async function (note, pauseUntil) {
    const at = Date.now();
    const left = rest.filter(function (c) { return c.uid > cursor; }).length;
    if (stats.sent === 0 && stats.failed > 0 && (left === 0 || state.first)) {
      // Nothing went out at all: back to draft so it can be fixed and sent again.
      await fs.patch(path, {
        status: "draft", sendCursor: null, sendLeaseUntil: 0, recipients: total, stats: stats, sendErrors: errors,
        sendNote: note || "Nothing was sent.", lastFailedAt: at, updatedAt: at,
      });
      return { ok: false, status: "draft", sent: 0, failed: stats.failed, total: total, recipients: total, stats: stats, errors: errors };
    }
    if (left === 0) {
      await fs.patch(path, {
        status: "sent", sentAt: at, sendLeaseUntil: 0, sendCursor: cursor, recipients: total, stats: stats,
        sendErrors: errors, sendNote: "", updatedAt: at,
      });
      return { ok: true, status: "sent", sent: stats.sent, failed: stats.failed, total: total, recipients: total, stats: stats, errors: errors };
    }
    await fs.patch(path, {
      status: "sending", sendLeaseUntil: pauseUntil || 0, sendCursor: cursor, recipients: total, stats: stats,
      sendErrors: errors, sendNote: note || "", updatedAt: at,
    });
    return {
      ok: true, status: "sending", sent: stats.sent, failed: stats.failed, total: total, recipients: total,
      stats: stats, errors: errors, note: note || "",
    };
  };

  if (!rest.length) return await finish("");

  // How many this run may send: the per-run cap and what the limits still allow.
  let allow;
  try {
    allow = await emailAllowance(env, fs);
  } catch (e) {
    const at = Date.now();
    await fs.patch(path, state.first
      ? { status: "draft", sendCursor: null, sendLeaseUntil: 0, updatedAt: at }
      : { sendLeaseUntil: 0, updatedAt: at }).catch(function () {});
    throw httpError(503, "Could not read the email counters. Nothing was sent.");
  }
  const size = Math.min(newsletterPerRun(env), rest.length, allow.dayLeft, allow.monthLeft);
  if (size <= 0) {
    const monthly = allow.monthLeft <= 0;
    const note = monthly
      ? "Paused: the monthly email limit (" + allow.limits.monthly + ") is used up. The rest go out next month."
      : "Paused: today's email limit (" + allow.limits.daily + ") is used up. The rest go out tomorrow.";
    return await finish(note, monthly ? nextSastMonth() : nextSastDay());
  }

  let ticket;
  try {
    ticket = await reserveEmails(env, size);
  } catch (e) {
    if (e.code !== "EMAIL_LIMIT") {
      // Counter unavailable: fail closed, nothing is sent.
      const at = Date.now();
      await fs.patch(path, state.first
        ? { status: "draft", sendCursor: null, sendLeaseUntil: 0, sendNote: e.message, updatedAt: at }
        : { sendLeaseUntil: at + 10 * 60 * 1000, sendNote: "Paused: " + e.message, updatedAt: at }).catch(function () {});
      throw e;
    }
    return await finish("Paused: " + e.message, e.kind === "daily" ? nextSastDay() : nextSastMonth());
  }

  const brand = await emailBrand(fs);
  const chunk = rest.slice(0, size);
  const started = Date.now();
  let streak = 0;
  let stopNote = "";
  let pauseUntil = 0;
  for (let i = 0; i < chunk.length; i++) {
    // Never run past the lease: another run may take over once it ends.
    if (Date.now() > state.leaseUntil - 20000) break;
    const due = started + i * NEWSLETTER_GAP_MS - Date.now();
    if (due > 0) await sleep(due);
    const c = chunk[i];
    try {
      const unsub = SITE_URL + UNSUBSCRIBE_PATH + "?t=" + (await unsubscribeToken(env, c.uid));
      const name = c.name || "there";
      const r = renderEmail(tpl, Object.assign(baseVars(SITE_URL), {
        customer: { name: name, firstName: name.split(/\s+/)[0], email: c.email },
      }), { brand: brand, unsubscribeUrl: unsub });
      await sendEmail(env, {
        from: FROM_HELLO, to: c.email, replyTo: "hello@kauafragrances.co.za",
        subject: r.subject, html: r.html, text: r.text,
        headers: { "List-Unsubscribe": "<" + unsub + ">", "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
      }, ticket);
      stats.sent++;
      streak = 0;
    } catch (e) {
      stats.failed++;
      streak++;
      const m = String((e && e.message) || e).slice(0, 200);
      if (errors.length < 10 && errors.indexOf(m) < 0) errors.push(m);
      if (e && e.code === "EMAIL_LIMIT") {
        cursor = c.uid;
        stopNote = "Paused: " + e.message;
        pauseUntil = e.kind === "daily" ? nextSastDay() : nextSastMonth();
        break;
      }
    }
    cursor = c.uid;
    if (streak >= NEWSLETTER_FAIL_STREAK) {
      stopNote = "Paused after " + streak + " failed emails in a row (" + errors[errors.length - 1] + "). Retrying in 30 minutes.";
      pauseUntil = Date.now() + 30 * 60 * 1000;
      break;
    }
    if ((i + 1) % NEWSLETTER_SAVE_EVERY === 0 && i < chunk.length - 1) {
      try {
        await fs.patch(path, { sendCursor: cursor, stats: stats, sendErrors: errors, updatedAt: Date.now() });
      } catch (e) {
        break; // progress can't be saved: stop rather than risk sending twice
      }
    }
  }
  return await finish(stopNote, pauseUntil);
}

/** POST /api/newsletter/send { newsletterId } — admin only. Sends the first run; the cron sends the rest. */
async function handleNewsletterSend(request, env) {
  if (!emailConfigured(env) || !env.FIREBASE_SERVICE_ACCOUNT) return json({ error: "Email not configured" }, 503);
  if (!(await adminAuthorized(request, env))) return json({ error: "Forbidden" }, 403);
  if (!env.NEWSLETTER_SECRET) {
    return json({ error: "Newsletters aren't set up yet: add the NEWSLETTER_SECRET Worker secret." }, 503);
  }
  let body;
  try { body = (await request.json()) || {}; } catch { return json({ error: "Bad request" }, 400); }
  const id = String(body.newsletterId || "");
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) return json({ error: "Bad newsletter id" }, 400);
  try {
    const r = await startNewsletter(env, id, false);
    if (r.status === "draft") return json(Object.assign({}, r, { error: (r.errors && r.errors[0]) || "Nothing was sent." }), 502);
    return json(r, 200);
  } catch (e) {
    return json({ error: e && e.status ? e.message : "Could not send the newsletter." }, (e && e.status) || 500);
  }
}

/**
 * Cron: one newsletter run per invocation — continue a "sending" newsletter
 * whose lease has expired, else start one whose scheduled time has passed.
 */
async function sendDueNewsletters(env) {
  if (!env.FIREBASE_SERVICE_ACCOUNT || !emailConfigured(env) || !env.NEWSLETTER_SECRET) return;
  const fs = new Firestore(env);
  let sending = [];
  try {
    sending = await fs.query("newsletters", "status", "EQUAL", "sending", 10);
  } catch (e) {
    return;
  }
  for (const nl of sending) {
    if ((Number(nl.sendLeaseUntil) || 0) > Date.now() || typeof nl.sendCursor !== "string") continue;
    try {
      if (await continueNewsletter(env, fs, nl.id)) return;
    } catch (e) { /* recorded on the doc; tried again next time */ }
  }
  let rows = [];
  try {
    rows = await fs.query("newsletters", "status", "EQUAL", "scheduled", 20);
  } catch (e) {
    return;
  }
  for (const nl of rows) {
    const at = Number(nl.scheduledAt) || 0;
    if (!at || at > Date.now()) continue;
    try {
      if (await startNewsletter(env, nl.id, true)) return;
    } catch (e) { /* recorded on the doc / already claimed */ }
  }
}

/**
 * GET  /api/newsletter/unsubscribe?t=…  (link in the email) → unsubscribes.
 * POST same URL: one-click from the mail app (RFC 8058), or "resubscribe=1"
 * from the button on the confirmation page.
 */
async function handleUnsubscribe(request, env) {
  if (request.method !== "GET" && request.method !== "POST" && request.method !== "HEAD") {
    return unsubscribePage(405, "Not allowed", "Open the link from the email instead.");
  }
  const sorry = "Reply to any of our emails and we'll take you off the list by hand.";
  if (!env.NEWSLETTER_SECRET || !env.FIREBASE_SERVICE_ACCOUNT) {
    return unsubscribePage(503, "Something went wrong", "We couldn't update your preferences right now. " + sorry);
  }
  const token = new URL(request.url).searchParams.get("t") || "";
  const uid = await verifyUnsubscribeToken(env, token);
  if (!uid) return unsubscribePage(400, "This link isn't valid", "The unsubscribe link is incomplete or was changed. " + sorry);
  // Mail scanners and link previewers fetch links with HEAD or GET: neither may change anything.
  // GET shows a page with a button; only the POST from that button (or the mail app's one-click) unsubscribes.
  if (request.method === "HEAD") return new Response(null, { status: 200, headers: { "Cache-Control": "no-store" } });
  if (request.method === "GET") {
    return unsubscribePage(200, "Unsubscribe from our newsletter?", "Press the button to stop receiving newsletters from Kauā Fragrances. Order emails (receipts and delivery updates) will still arrive.", token, "confirm");
  }
  let resubscribe = false;
  if (request.method === "POST") {
    const form = await request.text().catch(function () { return ""; });
    resubscribe = /(^|&)resubscribe=1(&|$)/.test(form);
  }
  try {
    const fs = new Firestore(env);
    const doc = await fs.get("customers/" + uid);
    if (doc) {
      // Only the two keys firestore.rules lets a customer keep on their own
      // profile (keys().hasOnly), so their later profile saves still pass.
      await fs.patch("customers/" + uid, { newsletter: resubscribe, newsletterAt: Date.now() });
    }
  } catch (e) {
    return unsubscribePage(503, "Something went wrong", "We couldn't update your preferences right now. " + sorry);
  }
  if (resubscribe) {
    return unsubscribePage(200, "You're subscribed again", "Welcome back — you'll keep hearing about new scents and offers.");
  }
  return unsubscribePage(200, "You're unsubscribed",
    "You won't get any more newsletters from Kauā Fragrances. Order emails (receipts and delivery updates) still arrive as usual.", token);
}

/** Small branded page for the unsubscribe link. */
function unsubscribePage(status, title, message, token, mode) {
  const confirmForm = token && mode === "confirm"
    ? `<form method="post" action="${UNSUBSCRIBE_PATH}?t=${esc(token)}" style="margin-top:22px">
        <input type="hidden" name="confirm" value="1">
        <button type="submit" style="background:#141210;border:0;color:#fff;border-radius:999px;padding:12px 26px;font:inherit;font-size:15px;font-weight:700;cursor:pointer">Yes, unsubscribe me</button>
      </form>` : "";
  const again = token && mode !== "confirm"
    ? `<form method="post" action="${UNSUBSCRIBE_PATH}?t=${esc(token)}" style="margin-top:22px">
        <input type="hidden" name="resubscribe" value="1">
        <button type="submit" style="background:none;border:1px solid #d8d2ca;color:#3b352f;border-radius:999px;padding:10px 20px;font:inherit;font-size:14px;cursor:pointer">Unsubscribed by mistake? Subscribe again</button>
      </form>` : "";
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><meta name="color-scheme" content="light"><title>${esc(title)} · Kauā Fragrances</title></head>
<body style="margin:0;background:#f4f3f0;font-family:'Segoe UI',system-ui,-apple-system,Arial,sans-serif;color:#141210">
<main style="max-width:480px;margin:48px auto;padding:0 16px">
  <div style="background:#fff;border-radius:16px;padding:32px 26px;text-align:center;border-top:3px solid #141210">
    <img src="${SITE_URL}/logo-mark.png" alt="" width="52" height="52" style="object-fit:contain">
    <div style="font-weight:800;letter-spacing:5px;font-size:16px;margin-top:6px">KAUĀ&nbsp;FRAGRANCES</div>
    <h1 style="font-size:22px;margin:22px 0 8px">${esc(title)}</h1>
    <p style="line-height:1.6;color:#3b352f;margin:0">${esc(message)}</p>
    ${confirmForm}${again}
    <p style="margin-top:26px"><a href="${SITE_URL}" style="color:#7a4a2b;font-weight:700">Visit the shop</a></p>
  </div>
</main></body></html>`;
  return new Response(html, {
    status: status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Robots-Tag": "noindex",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src https:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    },
  });
}

// ---------- helpers ----------
/** Code, else the promotion name (automatic offers have no code). */
function discountLabel(order) {
  if (order.discountCode) return String(order.discountCode);
  const p = Array.isArray(order.promotions) && order.promotions[0];
  return p && p.name ? String(p.name) : '';
}
/** Only what the checkout needs to show and re-check a code — no usage counts or limits. */
function publicDiscount(d) {
  const out = {};
  for (const k of ['code', 'active', 'type', 'value', 'mechanic', 'scope', 'minSpend', 'expiresAt',
    'bundleQty', 'bundleReward', 'bundleValue', 'bundleFree', 'bundleFreePercent',
    'startsAt', 'freeDelivery', 'productIds', 'gender', 'category', 'sizeKeys', 'minQty', 'maxDiscount',
    'oncePerCustomer', 'firstOrderOnly']) {
    if (d[k] !== undefined) out[k] = d[k];
  }
  return out;
}
function safeUrl(u) {
  const s = String(u || '').trim();
  return /^https?:\/\//i.test(s) ? s : '';
}
function addressLine(d) {
  return [d.line1, d.line2, d.city, d.province, d.postalCode, d.country].filter(Boolean).join(', ');
}
function money(v) { return 'R' + (Number(v) || 0).toFixed(2).replace(/\.00$/, ''); }
function clip(s, n) { return typeof s === 'string' ? s.slice(0, n) : ''; }
function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });
}
function cors(res, request) {
  const o = request.headers.get('Origin');
  if (o) {
    res.headers.set('Access-Control-Allow-Origin', o);
    res.headers.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.headers.set('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Admin-Key');
    res.headers.set('Vary', 'Origin');
  }
  return res;
}
