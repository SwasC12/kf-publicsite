// FROZEN COPY of the discount maths in worker/index.js at commit c04b39e.
// Reference for the parity tests: the new engine must match it for old codes. Do not edit.

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function normText(s) { return String(s == null ? "" : s).trim().toLowerCase(); }

function fmtDay(ms) {
  const d = new Date(Number(ms) + 2 * 3600 * 1000);
  return d.getUTCDate() + " " + DISCOUNT_MONTHS[d.getUTCMonth()] + " " + d.getUTCFullYear();
}

function expandLines(lines) {
  const units = [];
  for (const line of lines) for (let i = 0; i < line.qty; i++) units.push(line.unitPrice);
  return units;
}

function totalUnits(lines) {
  return lines.reduce(function (n, line) { return n + line.qty; }, 0);
}

function linesSubtotal(lines) {
  return lines.reduce(function (s, line) { return s + line.unitPrice * line.qty; }, 0);
}

function lineSizeKey(l) {
  if (l.sizeKey) return String(l.sizeKey);
  const m = /(\d+)\s*ml/i.exec(String(l.size || ""));
  return m && ["30", "50", "100"].indexOf(m[1]) >= 0 ? "size" + m[1] : "";
}

function hasTargeting(d) {
  return !!((Array.isArray(d.productIds) && d.productIds.length) || normText(d.gender) || normText(d.category) ||
    (Array.isArray(d.sizeKeys) && d.sizeKeys.length));
}

function lineMatches(d, l) {
  if (Array.isArray(d.productIds) && d.productIds.length && d.productIds.indexOf(String(l.productId || "")) < 0) return false;
  if (normText(d.gender) && normText(l.gender) !== normText(d.gender)) return false;
  if (normText(d.category) && normText(l.category) !== normText(d.category)) return false;
  if (Array.isArray(d.sizeKeys) && d.sizeKeys.length && d.sizeKeys.indexOf(lineSizeKey(l)) < 0) return false;
  return true;
}

function matchingLines(d, lines) {
  return hasTargeting(d) ? lines.filter(function (l) { return lineMatches(d, l); }) : lines;
}

function computeDiscount(d, lines) {
  const matching = matchingLines(d, lines);
  const base = linesSubtotal(matching);
  const mech = d.mechanic || "order";
  const value = Number(d.value || 0);
  let amt = 0;

  if (mech === "order") {
    amt = d.type === "percent" ? (base * value) / 100 : value;
  } else if (mech === "item") {
    for (const price of expandLines(matching)) {
      amt += d.type === "percent" ? (price * value) / 100 : Math.min(value, price);
    }
  } else if (mech === "bundle") {
    const n = Math.max(1, Number(d.bundleQty) || 1);
    const units = expandLines(matching).sort(function (a, b) { return b - a; });
    const groups = Math.floor(units.length / n);
    if (groups > 0) {
      const participating = units.slice(0, groups * n);
      const partSum = participating.reduce(function (s, price) { return s + price; }, 0);
      const reward = d.bundleReward || "percent";
      if (reward === "percent") amt = (partSum * Number(d.bundleValue || 0)) / 100;
      else if (reward === "fixed") amt = groups * Number(d.bundleValue || 0);
      else if (reward === "price") amt = Math.max(0, partSum - groups * Number(d.bundleValue || 0));
      else if (reward === "free") {
        const k = Math.max(1, Number(d.bundleFree) || 1);
        const pct = freePercent(d);
        for (let g = 0; g < groups; g++) {
          const group = participating.slice(g * n, g * n + n);
          for (let i = 0; i < k && i < group.length; i++) amt += (group[group.length - 1 - i] * pct) / 100;
        }
      }
    }
  }
  amt = round2(amt);
  if (d.maxDiscount != null && Number(d.maxDiscount) > 0) amt = Math.min(amt, Number(d.maxDiscount));
  return Math.min(round2(amt), base);
}

function freePercent(d) {
  const p = Number(d.bundleFreePercent);
  return p > 0 && p < 100 ? p : 100;
}

function discountError(d, lines, channel, now) {
  now = now || Date.now();
  const subtotal = linesSubtotal(lines);
  if (d.active !== true) return "This code is not active.";
  const scope = d.scope || "both";
  if (scope !== "both" && scope !== channel) {
    return channel === "pos" ? "This code can't be used at the till." : "This code isn't valid online.";
  }
  if (d.startsAt && now < Number(d.startsAt)) return "This code is only valid from " + fmtDay(d.startsAt) + ".";
  if (d.expiresAt && now > Number(d.expiresAt)) return "This code has expired.";
  if (d.maxUses != null && (Number(d.usedCount) || 0) >= Number(d.maxUses)) return "This code has reached its usage limit.";
  if (d.minSpend && subtotal < Number(d.minSpend)) return "Spend at least R" + d.minSpend + " to use this code.";
  const targeted = hasTargeting(d);
  const units = totalUnits(matchingLines(d, lines));
  if (targeted && units === 0) return "This code isn't valid for the items in your cart.";
  const what = targeted ? "qualifying items" : "items";
  if (d.minQty && units < Number(d.minQty)) return "Add at least " + d.minQty + " " + what + " to use this code.";
  if ((d.mechanic || "order") === "bundle") {
    const n = Math.max(1, Number(d.bundleQty) || 1);
    if (units < n) return "Add at least " + n + " " + what + " to use this code.";
  } else if (computeDiscount(d, lines) <= 0) {
    if (d.freeDelivery !== true) return "This code gives no discount on your cart.";
    if (channel === "pos") return "This code only gives free delivery on online orders.";
  }
  return null;
}

const DISCOUNT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export { computeDiscount, discountError };
