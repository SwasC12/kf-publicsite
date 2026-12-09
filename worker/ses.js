// Amazon SES (API v2) for the shop Worker — no SDK, just WebCrypto.
//
// - signV4(): AWS Signature Version 4 (HMAC-SHA256 / SHA-256), tested against
//   the published AWS SigV4 test-suite vector "get-vanilla" in email.test.mjs.
// - sendSes(): SESv2 SendEmail (POST /v2/email/outbound-emails) with
//   Content.Simple (subject, HTML + text body, UTF-8) and custom Headers
//   (the SESv2 Message type supports up to 15 of them).
//
// Secrets: AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY. Var: SES_REGION.
// Optional var: SES_CONFIGURATION_SET. The only IAM action used is ses:SendEmail.
// Nothing here ever logs or returns a secret.

const enc = new TextEncoder();

function hex(buf) {
  return Array.from(new Uint8Array(buf), function (b) { return b.toString(16).padStart(2, "0"); }).join("");
}

async function sha256Hex(data) {
  return hex(await crypto.subtle.digest("SHA-256", typeof data === "string" ? enc.encode(data) : data));
}

async function hmac(key, data) {
  const k = await crypto.subtle.importKey("raw", typeof key === "string" ? enc.encode(key) : key,
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", k, enc.encode(data));
}

/** RFC 3986 encoding as SigV4 wants it (unreserved: A-Z a-z 0-9 - _ . ~). */
function uriEncode(s) {
  return encodeURIComponent(s).replace(/[!'()*]/g, function (c) { return "%" + c.charCodeAt(0).toString(16).toUpperCase(); });
}

/** "20150830T123600Z" */
export function amzDate(ms) {
  return new Date(ms).toISOString().replace(/[:-]|\.\d{3}/g, "");
}

/**
 * Sign a request with AWS SigV4. Returns the headers to send (the given
 * headers plus Host, X-Amz-Date and Authorization). Every given header is signed.
 * { method, url, headers?, body?, accessKeyId, secretAccessKey, region, service, date? (ms) }
 */
export async function signV4(req) {
  const u = new URL(req.url);
  const method = String(req.method || "GET").toUpperCase();
  const stamp = req.amzDate || amzDate(req.date == null ? Date.now() : req.date);
  const day = stamp.slice(0, 8);
  const body = req.body == null ? "" : req.body;

  const all = {};
  for (const k of Object.keys(req.headers || {})) all[k.toLowerCase()] = String(req.headers[k]);
  all["host"] = u.host;
  all["x-amz-date"] = stamp;
  const names = Object.keys(all).sort();
  const canonicalHeaders = names.map(function (n) { return n + ":" + all[n].trim().replace(/\s+/g, " ") + "\n"; }).join("");
  const signedHeaders = names.join(";");

  const path = u.pathname.split("/").map(function (seg) { return uriEncode(decodeURIComponent(seg)); }).join("/") || "/";
  const query = Array.from(u.searchParams.entries())
    .map(function (kv) { return [uriEncode(kv[0]), uriEncode(kv[1])]; })
    .sort(function (a, b) { return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0; })
    .map(function (kv) { return kv[0] + "=" + kv[1]; })
    .join("&");

  const canonicalRequest = [method, path, query, canonicalHeaders, signedHeaders, await sha256Hex(body)].join("\n");
  const scope = day + "/" + req.region + "/" + req.service + "/aws4_request";
  const stringToSign = ["AWS4-HMAC-SHA256", stamp, scope, await sha256Hex(canonicalRequest)].join("\n");

  const kDate = await hmac("AWS4" + req.secretAccessKey, day);
  const kRegion = await hmac(kDate, req.region);
  const kService = await hmac(kRegion, req.service);
  const kSigning = await hmac(kService, "aws4_request");
  const signature = hex(await hmac(kSigning, stringToSign));

  const out = Object.assign({}, req.headers || {});
  out["Host"] = u.host;
  out["X-Amz-Date"] = stamp;
  out["Authorization"] = "AWS4-HMAC-SHA256 Credential=" + req.accessKeyId + "/" + scope +
    ", SignedHeaders=" + signedHeaders + ", Signature=" + signature;
  return out;
}

function isAscii(s) { return /^[\x20-\x7e]*$/.test(s); }

/**
 * RFC 2047 encoded-words (UTF-8, base64) for a header value that isn't plain
 * ASCII. Split into words of ≤ 45 bytes, never inside a UTF-8 character.
 */
export function encodeWord(s) {
  const str = String(s);
  if (isAscii(str)) return str;
  const words = [];
  let cur = "";
  for (const ch of str) {
    if (enc.encode(cur + ch).length > 45) { words.push(cur); cur = ""; }
    cur += ch;
  }
  if (cur) words.push(cur);
  return words.map(function (w) {
    let bin = "";
    for (const b of enc.encode(w)) bin += String.fromCharCode(b);
    return "=?UTF-8?B?" + btoa(bin) + "?=";
  }).join(" ");
}

/** "Kauā Fragrances <hello@x>" → "=?UTF-8?B?…?= <hello@x>" (SES wants 7-bit ASCII addresses). */
export function encodeAddress(a) {
  const s = String(a || "").trim();
  const m = /^(.*?)\s*<([^<>\s]+@[^<>\s]+)>$/.exec(s);
  if (!m) return s;
  const name = m[1].replace(/^"|"$/g, "").trim();
  if (!name) return m[2];
  if (isAscii(name)) return (/[",;:<>@()[\]\\]/.test(name) ? '"' + name.replace(/["\\]/g, "\\$&") + '"' : name) + " <" + m[2] + ">";
  return encodeWord(name) + " <" + m[2] + ">";
}

function list(v) {
  return (Array.isArray(v) ? v : [v]).map(function (x) { return String(x || "").trim(); }).filter(Boolean);
}

export function sesConfigured(env) {
  return !!(env && env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY && env.SES_REGION);
}

/** The SESv2 SendEmail request body for one message. */
export function sesBody(env, msg) {
  const to = list(msg.to);
  if (!to.length) throw new Error("SES: no recipient");
  const headers = [];
  for (const name of Object.keys(msg.headers || {})) {
    const value = String(msg.headers[name]);
    if (!/^[!-9;-~]{1,126}$/.test(name) || !value || value.length > 995 || !isAscii(value)) {
      throw new Error("SES: header " + name + " is not valid ASCII or is too long");
    }
    headers.push({ Name: name, Value: value });
  }
  if (headers.length > 15) throw new Error("SES: at most 15 custom headers");
  const body = { Html: { Data: String(msg.html || ""), Charset: "UTF-8" } };
  if (msg.text) body.Text = { Data: String(msg.text), Charset: "UTF-8" };
  const simple = { Subject: { Data: encodeWord(msg.subject || ""), Charset: "UTF-8" }, Body: body };
  if (headers.length) simple.Headers = headers;
  const out = {
    FromEmailAddress: encodeAddress(msg.from),
    Destination: { ToAddresses: to.map(encodeAddress) },
    Content: { Simple: simple },
  };
  const replyTo = list(msg.replyTo || []);
  if (replyTo.length) out.ReplyToAddresses = replyTo.map(encodeAddress);
  if (env.SES_CONFIGURATION_SET) out.ConfigurationSetName = String(env.SES_CONFIGURATION_SET);
  return out;
}

function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

/**
 * Send one email through SES. Retries once on throttling (HTTP 429 /
 * TooManyRequestsException / Throttling) after a short backoff.
 * msg: { from, to (string | string[]), subject, html, text?, replyTo?, headers? }
 * Resolves { messageId }; throws an Error with .status and .code otherwise.
 */
export async function sendSes(env, msg, opts) {
  if (!sesConfigured(env)) throw Object.assign(new Error("SES is not configured (AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, SES_REGION)."), { status: 503, code: "NotConfigured" });
  const region = String(env.SES_REGION).trim();
  if (!/^[a-z]{2}(-[a-z]+)+-\d$/.test(region)) throw Object.assign(new Error("SES_REGION looks wrong: " + region), { status: 503, code: "NotConfigured" });
  const url = "https://email." + region + ".amazonaws.com/v2/email/outbound-emails";
  const payload = JSON.stringify(sesBody(env, msg));
  const backoff = (opts && opts.backoffMs != null) ? opts.backoffMs : 1000;
  for (let attempt = 0; ; attempt++) {
    const headers = await signV4({
      method: "POST", url: url, body: payload,
      headers: { "Content-Type": "application/json" },
      accessKeyId: String(env.AWS_ACCESS_KEY_ID).trim(), secretAccessKey: String(env.AWS_SECRET_ACCESS_KEY).trim(),
      region: region, service: "ses",
    });
    delete headers["Host"]; // fetch sets it (and refuses to override it)
    let res;
    try {
      res = await fetch(url, { method: "POST", headers: headers, body: payload });
    } catch (e) {
      throw Object.assign(new Error("SES unreachable: " + String((e && e.message) || e).slice(0, 120)), { status: 503, code: "Network" });
    }
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
    if (res.ok) return { messageId: (data && data.MessageId) || "" };
    const type = String(res.headers.get("x-amzn-ErrorType") || (data && (data.__type || data.code)) || "").split(":")[0].split("#").pop();
    const message = String((data && (data.message || data.Message)) || text || "").slice(0, 300);
    const throttled = res.status === 429 || /TooManyRequests|Throttl/i.test(type);
    if (throttled && attempt === 0) { await wait(backoff + Math.floor(Math.random() * 250)); continue; }
    throw Object.assign(new Error("SES " + res.status + (type ? " " + type : "") + ": " + message), { status: res.status, code: type || "SesError" });
  }
}
