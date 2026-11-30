// Promotion engine tests. Run: npm run test:engine   (Node 23.6+ runs the .ts directly)
import {
  evaluatePromotion, priceCart, fromLegacyDiscount, promoStatus, customerKey, redemptionId, usageId,
  lineQualifies, toCents, saClock, evalConditions,
} from '../engine.ts';
import * as legacy from './legacy-reference.mjs';

let pass = 0, fail = 0;
function check(label, cond, extra) {
  if (cond) pass++;
  else { fail++; console.log('FAIL', label, extra === undefined ? '' : JSON.stringify(extra)); }
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Fixed clock: Wednesday 4 Mar 2026, 10:00 South African time.
const NOW = Date.UTC(2026, 2, 4, 8, 0, 0);
const online = { channel: 'online', now: NOW };
const pos = { channel: 'pos', now: NOW };

const line = (productId, unitPrice, qty, extra = {}) => ({ productId, unitPrice, qty, ...extra });
const promo = (over) => ({
  id: 'p1', name: 'Test', method: 'automatic', channels: ['online', 'pos'], state: 'active',
  reward: { kind: 'percent', percent: 10, applyTo: 'qualifying' }, ...over,
});

// ===========================================================================
// 1. Parity with the old engine (random carts x random old codes)
// ===========================================================================
let seed = 42;
const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
const pick = (a) => a[Math.floor(rnd() * a.length)];
const PRODUCTS = [
  { productId: 'a', gender: 'Men', category: 'Oud' },
  { productId: 'b', gender: 'Women', category: 'Floral' },
  { productId: 'c', gender: 'Unisex', category: 'Fresh' },
  { productId: 'd', gender: 'Women', category: 'Oud' },
];
const PRICES = [80, 99.99, 110, 149.5, 160, 200, 249.99, 0.5];
const SIZES = ['size30', 'size50', 'size100', null];

function randomCart() {
  const n = 1 + Math.floor(rnd() * 4);
  const out = [];
  for (let i = 0; i < n; i++) {
    const p = pick(PRODUCTS);
    const sk = pick(SIZES);
    out.push({ ...p, unitPrice: pick(PRICES), qty: 1 + Math.floor(rnd() * 4), sizeKey: sk, size: sk ? sk.replace('size', '') + 'ml' : null });
  }
  return out;
}
function randomLegacy() {
  const mech = pick(['order', 'order', 'item', 'bundle']);
  const d = {
    code: 'C' + Math.floor(rnd() * 1e6),
    type: pick(['percent', 'fixed']),
    value: pick([5, 10, 15, 25, 50, 100, 33.33]),
    active: rnd() > 0.05,
    scope: pick(['both', 'both', 'online', 'pos']),
    mechanic: mech,
  };
  if (rnd() < 0.3) d.minSpend = pick([100, 200, 500]);
  if (rnd() < 0.2) d.minQty = pick([2, 3]);
  if (rnd() < 0.2) d.maxDiscount = pick([20, 50]);
  if (rnd() < 0.1) { d.maxUses = 5; d.usedCount = pick([0, 5]); }
  if (rnd() < 0.1) d.expiresAt = NOW + pick([-1, 1]) * 86400000;
  if (rnd() < 0.1) d.startsAt = NOW + pick([-1, 1]) * 86400000;
  if (rnd() < 0.25) d.gender = pick(['men', 'Women', 'unisex']);
  if (rnd() < 0.2) d.category = pick(['oud', 'Floral']);
  if (rnd() < 0.2) d.sizeKeys = [pick(['size30', 'size50', 'size100'])];
  if (rnd() < 0.15) d.productIds = [pick(['a', 'b', 'c'])];
  if (rnd() < 0.15) d.freeDelivery = true;
  if (mech === 'bundle') {
    d.bundleQty = pick([2, 3, 4]);
    d.bundleReward = pick(['percent', 'fixed', 'price', 'free']);
    d.bundleValue = pick([10, 30, 150, 50]);
    d.bundleFree = pick([1, 2]);
    if (rnd() < 0.3) d.bundleFreePercent = 50;
  }
  return d;
}

let exact = 0, oneCent = 0, mismatch = 0, msgMismatch = 0, okMismatch = 0;
const N = 20000;
for (let t = 0; t < N; t++) {
  const d = randomLegacy();
  const cart = randomCart();
  const ch = pick(['online', 'pos']);
  const legErr = legacy.discountError({ ...d }, cart, ch, NOW);
  const legAmt = legacy.computeDiscount({ ...d }, cart);
  const r = evaluatePromotion(fromLegacyDiscount(d), cart, { channel: ch, now: NOW });
  if ((legErr === null) !== r.ok) { okMismatch++; if (okMismatch <= 5) console.log('ok mismatch', JSON.stringify({ d, cart, ch, legErr, r: r.reason })); continue; }
  if (legErr !== null) { if (legErr !== r.reason) { msgMismatch++; if (msgMismatch <= 5) console.log('msg mismatch', legErr, '|', r.reason, JSON.stringify(d)); } continue; }
  const diff = Math.abs(toCents(legAmt) - r.discountCents);
  if (diff === 0) exact++; else if (diff === 1) oneCent++; else { mismatch++; if (mismatch <= 5) console.log('amount mismatch', legAmt, r.discount, JSON.stringify({ d, cart })); }
}
check(`parity: valid/invalid decisions identical (${N} carts)`, okMismatch === 0, okMismatch);
check('parity: rejection messages identical', msgMismatch === 0, msgMismatch);
check('parity: amounts identical (or 1c rounding)', mismatch === 0, { exact, oneCent, mismatch });
console.log(`  parity amounts: ${exact} exact, ${oneCent} differ by 1c (old engine float rounding), ${mismatch} wrong`);

// ===========================================================================
// 2. Old per-customer rules (Worker-checked online; ignored at the till)
// ===========================================================================
{
  const once = fromLegacyDiscount({ code: 'ONCE', type: 'percent', value: 10, active: true, oncePerCustomer: true });
  const cart = [line('a', 100, 1)];
  check('legacy once: anonymous online → sign in', evaluatePromotion(once, cart, online).reason === "Please sign in to use this code — it's limited to one use per customer.");
  check('legacy once: used before → refused', evaluatePromotion(once, cart, { ...online, customer: { key: 'uid:1', paidOrderCount: 2, promoUses: { 'legacy:ONCE': 1 } } }).reason === "You've already used this code.");
  check('legacy once: first time → ok', evaluatePromotion(once, cart, { ...online, customer: { key: 'uid:1', paidOrderCount: 2, promoUses: {} } }).ok);
  check('legacy once: till ignores customer rules', evaluatePromotion(once, cart, pos).ok);
  const first = fromLegacyDiscount({ code: 'FIRST', type: 'fixed', value: 20, active: true, firstOrderOnly: true });
  check('legacy first: anonymous online → sign in', evaluatePromotion(first, cart, online).reason === "Please sign in to use this code — it's for first orders only.");
  check('legacy first: returning → refused', evaluatePromotion(first, cart, { ...online, customer: { key: 'e', paidOrderCount: 1 } }).reason === 'This code is only for your first order.');
  check('legacy first: new customer → ok', evaluatePromotion(first, cart, { ...online, customer: { key: 'e', paidOrderCount: 0 } }).ok);
  check('legacy first: till ignores', evaluatePromotion(first, cart, pos).ok);
}

// ===========================================================================
// 3. Mechanics
// ===========================================================================
{
  const cart = [line('a', 100, 2), line('b', 50, 1), line('c', 200, 1)]; // 450
  const r = (reward, over = {}) => evaluatePromotion(promo({ reward, ...over }), cart, online);
  check('percent off order', r({ kind: 'percent', percent: 10, applyTo: 'qualifying' }).discountCents === 4500);
  check('fixed off order', r({ kind: 'fixed', amount: 60, applyTo: 'qualifying' }).discountCents === 6000);
  check('fixed off order capped at subtotal', r({ kind: 'fixed', amount: 9999, applyTo: 'qualifying' }).discountCents === 45000);
  check('fixed off each unit', r({ kind: 'fixed', amount: 20, applyTo: 'each' }).discountCents === 8000);
  check('fixed per unit never above unit price', r({ kind: 'fixed', amount: 75, applyTo: 'each' }).discountCents === 7500 * 3 + 5000);
  check('percent off cheapest 1', r({ kind: 'percent', percent: 100, applyTo: 'cheapest', count: 1 }).discountCents === 5000);
  check('percent off cheapest 2', r({ kind: 'percent', percent: 50, applyTo: 'cheapest', count: 2 }).discountCents === 2500 + 5000);
  check('fixed off most expensive', r({ kind: 'fixed', amount: 30, applyTo: 'mostExpensive', count: 1 }).discountCents === 3000);
  check('promo price per unit', r({ kind: 'price', price: 90 }).discountCents === 1000 * 2 + 0 + 11000);
  check('promo price never raises a price', r({ kind: 'price', price: 90 }).savings.every((s) => s.cents >= 0));
  check('max discounted units', r({ kind: 'fixed', amount: 20, applyTo: 'each' }, { limits: { maxDiscountedUnits: 2 } }).discountCents === 4000);
  check('maxDiscount cap', r({ kind: 'percent', percent: 50, applyTo: 'qualifying' }, { limits: { maxDiscount: 100 } }).discountCents === 10000);

  // multi-buy (units sorted dear → cheap: 200,100,100,50)
  check('multibuy 2 for R150', r({ kind: 'multibuy', groupSize: 2, reward: 'price', value: 150 }).discountCents === (300 - 150) * 100 + 0);
  check('multibuy 2 get 10% off', r({ kind: 'multibuy', groupSize: 2, reward: 'percent', value: 10 }).discountCents === 4500);
  check('buy 2 get 1 free (cheapest of each set)', r({ kind: 'multibuy', groupSize: 3, reward: 'free', freeCount: 1 }).discountCents === 10000);
  check('buy 1 get 1 half price, max 1 set', r({ kind: 'multibuy', groupSize: 2, reward: 'free', freeCount: 1, freePercent: 50 }, { limits: { maxApplications: 1 } }).discountCents === 5000);
  check('multibuy needs a full set', evaluatePromotion(promo({ reward: { kind: 'multibuy', groupSize: 5, reward: 'percent', value: 10 } }), cart, online).reason === 'Add at least 5 items to use this offer.');

  // allocation adds up exactly
  const pr = r({ kind: 'percent', percent: 33.33, applyTo: 'qualifying' });
  check('line savings add up to the discount', pr.savings.reduce((t, s) => t + s.cents, 0) === pr.discountCents, pr);
}

// ===========================================================================
// 4. Targeting: include / exclude / tags / sizes / sale items / gifts
// ===========================================================================
{
  const cart = [
    line('a', 100, 1, { gender: 'Men', category: 'Oud', sizeKey: 'size50', tags: ['Oud collection'] }),
    line('b', 150, 1, { gender: 'Women', category: 'Floral', sizeKey: 'size100', onSale: true }),
    line('c', 80, 1, { gender: 'Unisex', category: 'Fresh', sizeKey: 'size30' }),
    line('g', 120, 1, { isGift: true }),
  ];
  const pct = { kind: 'percent', percent: 10, applyTo: 'each' };
  const r = (targeting, extra = {}) => evaluatePromotion(promo({ reward: pct, targeting, ...extra }), cart, online);
  check('include by gender', r({ include: { genders: ['men'] } }).discountCents === 1000);
  check('include by size', r({ include: { sizeKeys: ['size100', 'size30'] } }).discountCents === 1500 + 800);
  check('include by tag (any case)', r({ include: { tags: ['oud COLLECTION'] } }).discountCents === 1000);
  check('exclude a category', r({ exclude: { categories: ['floral'] } }).discountCents === 1000 + 800);
  check('exclude sale items', r({ excludeSaleItems: true }).discountCents === 1000 + 800);
  check('gift lines never discounted', r(null).discountCents === 1000 + 1500 + 800);
  check('nothing matches → clear reason', r({ include: { productIds: ['zzz'] } }).reason === "This offer isn't valid for the items in your cart.");
  check('lineQualifies: gift false', !lineQualifies(promo({}), cart[3]));
}

// ===========================================================================
// 5. Conditions: AND / OR / nested, schedule windows, customers
// ===========================================================================
{
  const cart = [line('a', 100, 2, { sizeKey: 'size50' }), line('b', 150, 1, { sizeKey: 'size100' })]; // R350, 3 units
  const ok = (conditions, ctx = online) => evaluatePromotion(promo({ conditions }), cart, ctx).ok;
  // "Spend R300 AND buy 2 bottles"
  check('AND: spend ≥300 and qty ≥2', ok({ match: 'all', items: [{ field: 'subtotal', op: 'gte', value: 300 }, { field: 'quantity', op: 'gte', value: 2 }] }));
  check('AND fails when one fails', !ok({ match: 'all', items: [{ field: 'subtotal', op: 'gte', value: 400 }, { field: 'quantity', op: 'gte', value: 2 }] }));
  // "3 qualifying 50ml bottles OR spend R400"
  const or50 = { match: 'any', items: [
    { match: 'all', items: [{ field: 'sizeInCart', op: 'contains', value: 'size50' }, { field: 'quantity', op: 'gte', value: 3 }] },
    { field: 'subtotal', op: 'gte', value: 400 },
  ] };
  check('OR with nested AND group', ok(or50));
  check('channel condition', !ok({ match: 'all', items: [{ field: 'channel', op: 'eq', value: 'pos' }] }));
  check('in / notIn product', ok({ match: 'all', items: [{ field: 'productInCart', op: 'in', value: ['b', 'z'] }, { field: 'productInCart', op: 'notIn', value: ['z'] }] }));
  check('unique products', ok({ match: 'all', items: [{ field: 'uniqueProducts', op: 'eq', value: 2 }] }));
  check('SA clock: Wed 10:00', eq(saClock(NOW), { weekday: 3, minutes: 600 }));
  check('day of week condition', ok({ match: 'all', items: [{ field: 'dayOfWeek', op: 'in', value: [3, 4] }] }));
  check('time of day condition', ok({ match: 'all', items: [{ field: 'timeOfDay', op: 'lt', value: '12:00' }] }));
  check('schedule weekday window refuses', !evaluatePromotion(promo({ schedule: { weekdays: [5, 6] } }), cart, online).ok);
  check('schedule time window crossing midnight', !evaluatePromotion(promo({ schedule: { timeFrom: '22:00', timeTo: '06:00' } }), cart, online).ok);
  check('schedule time window inside', evaluatePromotion(promo({ schedule: { timeFrom: '09:00', timeTo: '17:00' } }), cart, online).ok);
  // customers
  const firstOnly = { match: 'all', items: [{ field: 'firstOrder', op: 'eq', value: true }] };
  check('customer rule online, no customer → sign in', evaluatePromotion(promo({ conditions: firstOnly }), cart, online).reason.startsWith('Please sign in'));
  check('customer rule at till, no customer → pick customer', evaluatePromotion(promo({ conditions: firstOnly }), cart, pos).reason === 'Pick the customer to use this offer.');
  check('new customer passes', ok(firstOnly, { ...online, customer: { key: 'k', paidOrderCount: 0 } }));
  check('returning fails', !ok(firstOnly, { ...online, customer: { key: 'k', paidOrderCount: 3 } }));
  const lapsed = { match: 'all', items: [{ field: 'daysSinceLastOrder', op: 'gte', value: 60 }] };
  check('inactive 60+ days passes', ok(lapsed, { ...online, customer: { key: 'k', paidOrderCount: 2, lastPaidOrderAt: NOW - 90 * 86400000 } }));
  check('recent customer fails inactive rule', !ok(lapsed, { ...online, customer: { key: 'k', paidOrderCount: 2, lastPaidOrderAt: NOW - 5 * 86400000 } }));
  check('selected customers', ok({ match: 'all', items: [{ field: 'customer', op: 'in', value: ['phone:27821234567'] }] }, { ...pos, customer: { key: customerKey({ phone: '082 123 4567' }) } }));
  check('evalConditions: empty group is true', evalConditions(null, {}));
  const spendOrFirst = { match: 'any', items: [{ field: 'subtotal', op: 'gte', value: 300 }, { field: 'firstOrder', op: 'eq', value: true }] };
  check('OR with customer rule: walk-in who spends enough qualifies', ok(spendOrFirst, pos) && ok(spendOrFirst, online));
  check('OR with customer rule: small spend, unknown customer → asked for customer', evaluatePromotion(promo({ conditions: spendOrFirst }), [line('a', 100, 1)], pos).reason === 'Pick the customer to use this offer.');
  check('OR with customer rule: small spend, first-order customer qualifies', evaluatePromotion(promo({ conditions: spendOrFirst }), [line('a', 100, 1)], { ...pos, customer: { key: 'k', paidOrderCount: 0 } }).ok);
  check('OR with customer rule: small spend, returning customer refused', !evaluatePromotion(promo({ conditions: spendOrFirst }), [line('a', 100, 1)], { ...pos, customer: { key: 'k', paidOrderCount: 3 } }).ok);
}

// ===========================================================================
// 6. Status, limits, channels
// ===========================================================================
{
  const cart = [line('a', 100, 1)];
  check('status draft', promoStatus(promo({ state: 'draft' }), NOW) === 'draft');
  check('status paused', promoStatus(promo({ state: 'paused' }), NOW) === 'paused');
  check('status scheduled', promoStatus(promo({ schedule: { startsAt: NOW + 1000 } }), NOW) === 'scheduled');
  check('status expired', promoStatus(promo({ schedule: { endsAt: NOW - 1000 } }), NOW) === 'expired');
  check('status depleted', promoStatus(promo({ limits: { totalUses: 3 }, usedCount: 3 }), NOW) === 'depleted');
  check('status active', promoStatus(promo({}), NOW) === 'active');
  check('paused never applies', !evaluatePromotion(promo({ state: 'paused' }), cart, online).ok);
  check('POS-only refused online', evaluatePromotion(promo({ channels: ['pos'] }), cart, online).reason === "This offer isn't valid online.");
  check('online-only refused at till', evaluatePromotion(promo({ channels: ['online'] }), cart, pos).reason === "This offer can't be used at the till.");
  check('usage limit reached', !evaluatePromotion(promo({ limits: { totalUses: 1 }, usedCount: 1 }), cart, online).ok);
  check('per-customer limit', !evaluatePromotion(promo({ limits: { perCustomer: 2 } }), cart, { ...online, customer: { key: 'k', promoUses: { p1: 2 } } }).ok);
  check('per-customer under limit', evaluatePromotion(promo({ limits: { perCustomer: 2 } }), cart, { ...online, customer: { key: 'k', promoUses: { p1: 1 } } }).ok);
}

// ===========================================================================
// 7. Pricing a cart: one discount per sale
// ===========================================================================
{
  const cart = [line('a', 100, 3)]; // R300
  const auto10 = promo({ id: 'auto10', name: '10% off', reward: { kind: 'percent', percent: 10, applyTo: 'qualifying' } });
  const code50 = promo({ id: 'c50', name: 'R50 off', method: 'coupon', code: 'SAVE50', reward: { kind: 'fixed', amount: 50, applyTo: 'qualifying' } });
  const code20 = promo({ id: 'c20', name: 'R20 off', method: 'coupon', code: 'SAVE20', reward: { kind: 'fixed', amount: 20, applyTo: 'qualifying' } });
  const q0 = priceCart([auto10, code50], cart, online);
  check('automatic applies without a code', q0.applied && q0.applied.promotionId === 'auto10' && q0.totalCents === 27000);
  check('coupon ignored unless entered', !q0.considered.some((r) => r.promotionId === 'c50'));
  const q1 = priceCart([auto10, code50], cart, online, ['save50']);
  check('best single offer wins (code R50 > auto R30)', q1.applied.promotionId === 'c50' && q1.discountCents === 5000);
  check('only one discount per sale', q1.discountCents === 5000 && q1.totalCents === 25000);
  const q2 = priceCart([auto10, code20], cart, online, ['SAVE20']);
  check('weaker code explained', q2.applied.promotionId === 'auto10' && q2.rejectedCodes[0].reason.startsWith('A better offer already applies'));
  const q3 = priceCart([auto10], cart, online, ['NOPE']);
  check('unknown code rejected', q3.rejectedCodes[0].reason === 'That code is not valid.');
  const tieA = promo({ id: 'tA', name: 'A', reward: { kind: 'fixed', amount: 30, applyTo: 'qualifying' }, priority: 1 });
  const tieB = promo({ id: 'tB', name: 'B', reward: { kind: 'fixed', amount: 30, applyTo: 'qualifying' }, priority: 5 });
  check('tie → higher priority', priceCart([tieA, tieB], cart, online).applied.promotionId === 'tB');
  const near = promo({ id: 'near', name: '3 for R250', description: '3 for R250', reward: { kind: 'multibuy', groupSize: 4, reward: 'price', value: 250 } });
  check('near-miss hint for automatic', priceCart([near], cart, online).hints[0] === 'Add 1 more item to get 3 for R250.');
  const spend = promo({ id: 'sp', name: 'Spend R400 get R50', minSpend: 400, reward: { kind: 'fixed', amount: 50, applyTo: 'qualifying' } });
  check('spend hint', priceCart([spend], cart, online).hints[0] === 'Spend R100 more to get Spend R400 get R50.');
  const fd = promo({ id: 'fd', name: 'Free delivery', reward: { kind: 'none' }, freeDelivery: true });
  const qd = priceCart([fd], cart, { ...online, deliveryFee: 60, deliveryMethod: 'delivery' });
  check('free delivery waives the fee', qd.deliveryFeeCents === 0 && qd.totalCents === 30000);
  const qc = priceCart([fd], cart, { ...online, deliveryFee: 0, deliveryMethod: 'collection' });
  check('free delivery on collection: valid, worth nothing', qc.applied && qc.discountCents === 0);
  check('total never negative', priceCart([promo({ reward: { kind: 'fixed', amount: 99999, applyTo: 'qualifying' } })], cart, online).totalCents === 0);
}

// ===========================================================================
// 7b. Advanced offers: buy X get Y, tiers, bundles, mix & match, gifts
// ===========================================================================
{
  const men50 = (id, price, qty = 1) => line(id, price, qty, { gender: 'Men', sizeKey: 'size50' });
  const women30 = (id, price, qty = 1) => line(id, price, qty, { gender: 'Women', sizeKey: 'size30' });
  const ev = (over, cart, ctx = online) => evaluatePromotion(promo(over), cart, ctx);

  // Buy 2 get 1 free (same group): 3 units → cheapest free
  const b2g1 = { reward: { kind: 'bxgy', buyQty: 2, getQty: 1, reward: 'free' } };
  check('bxgy: buy 2 get cheapest free', ev(b2g1, [men50('a', 200), men50('b', 150), men50('c', 100)]).discountCents === 10000);
  check('bxgy: repeats (6 items → 2 free)', ev(b2g1, [men50('a', 100, 6)]).discountCents === 20000);
  check('bxgy: max 1 application', ev({ ...b2g1, limits: { maxApplications: 1 } }, [men50('a', 100, 6)]).discountCents === 10000);
  check('bxgy: only 2 items → hint', ev(b2g1, [men50('a', 100, 2)]).hint === 'Add 1 more qualifying item to get Test.');
  // Buy 1 get 1 half price
  check('bxgy: buy 1 get 1 50% off', ev({ reward: { kind: 'bxgy', buyQty: 1, getQty: 1, reward: 'percent', value: 50 } }, [men50('a', 200), men50('b', 100)]).discountCents === 5000);
  // Separate groups: buy 2 men's 50ml, get a women's 30ml free
  const cross = { targeting: { include: { genders: ['men'] } }, reward: { kind: 'bxgy', buyQty: 2, getQty: 1, get: { genders: ['women'], sizeKeys: ['size30'] }, reward: 'free' } };
  check('bxgy groups: reward from another group', ev(cross, [men50('a', 200, 2), women30('w', 80)]).discountCents === 8000);
  check('bxgy groups: buy items never become the reward', ev(cross, [men50('a', 200, 3)]).ok === false);
  check('bxgy groups: missing reward item → hint', ev(cross, [men50('a', 200, 2)]).hint === 'Add 1 reward item to get Test.');
  check('bxgy: reward fixed price R50', ev({ reward: { kind: 'bxgy', buyQty: 1, getQty: 1, reward: 'price', value: 50 } }, [men50('a', 200), men50('b', 120)]).discountCents === 7000);

  // Tiers by quantity: 2+ = 10%, 3+ = 15%, 5+ = 20%
  const tiersQ = { reward: { kind: 'tiered', basis: 'quantity', tiers: [{ min: 2, type: 'percent', value: 10 }, { min: 3, type: 'percent', value: 15 }, { min: 5, type: 'percent', value: 20 }] } };
  check('tiers: 1 item → not yet', !ev(tiersQ, [men50('a', 100)]).ok);
  check('tiers: 3 items → 15%', ev(tiersQ, [men50('a', 100, 3)]).discountCents === 4500);
  check('tiers: 6 items → 20%', ev(tiersQ, [men50('a', 100, 6)]).discountCents === 12000);
  check('tiers: next-tier nudge in breakdown', ev(tiersQ, [men50('a', 100, 3)]).breakdown[0].includes('Add 2 more qualifying items for 20% off'));
  // Spend tiers: R300 → R30 off, R500 → R75 off
  const tiersS = { reward: { kind: 'tiered', basis: 'spend', tiers: [{ min: 300, type: 'fixed', value: 30 }, { min: 500, type: 'fixed', value: 75 }] } };
  check('spend tier R300', ev(tiersS, [men50('a', 160, 2)]).discountCents === 3000);
  check('spend tier R500', ev(tiersS, [men50('a', 160, 4)]).discountCents === 7500);
  check('spend tier: below → hint', ev(tiersS, [men50('a', 160)]).hint === 'Spend R140 more on qualifying items for R30 off.');
  // Quantity tier price: 3+ bottles R90 each
  check('tier price per unit', ev({ reward: { kind: 'tiered', basis: 'quantity', tiers: [{ min: 3, type: 'price', value: 90 }] } }, [men50('a', 110, 3)]).discountCents === 6000);

  // Bundle: 1 men's 50ml + 1 women's 30ml for R200
  const duo = { reward: { kind: 'bundle', pricing: 'price', value: 200, components: [{ selector: { genders: ['men'], sizeKeys: ['size50'] }, qty: 1, label: "men's 50ml" }, { selector: { genders: ['women'], sizeKeys: ['size30'] }, qty: 1, label: "women's 30ml" }] } };
  check('bundle price', ev(duo, [men50('a', 160), women30('w', 90)]).discountCents === 5000);
  check('bundle repeats', ev(duo, [men50('a', 160, 2), women30('w', 90, 2)]).discountCents === 10000);
  check('bundle incomplete → names the missing part', ev(duo, [men50('a', 160)]).reason === "Add the full bundle to use this offer: 1 x women's 30ml.");
  check('bundle % off', ev({ reward: { ...duo.reward, pricing: 'percent', value: 20 } }, [men50('a', 160), women30('w', 90)]).discountCents === 5000);

  // Mix and match vs same product
  const mm = (same) => ({ reward: { kind: 'multibuy', groupSize: 3, reward: 'price', value: 250, sameProduct: same } });
  const mixed = [men50('a', 110), men50('b', 110), men50('c', 110)];
  check('mix & match across products', ev(mm(false), mixed).discountCents === 8000);
  check('same product only: mixed basket gets nothing', !ev(mm(true), mixed).ok);
  check('same product only: 3 of one', ev(mm(true), [men50('a', 110, 3)]).discountCents === 8000);

  // Gifts
  const gift = { reward: { kind: 'none' }, minSpend: 300, gifts: [{ productId: 'mini', sizeKey: 'size30', name: 'Travel spray', qty: 1, value: 60 }] };
  const big = [men50('a', 160, 2)];
  const g1 = ev(gift, big);
  check('gift added when spend reached', g1.ok && g1.gifts.length === 1 && g1.giftValueCents === 6000);
  check('gift: spend not reached → hint', ev(gift, [men50('a', 160)]).hint === 'Spend R140 more to get Test.');
  check('gift out of stock → refused', ev(gift, big, { ...online, giftStock: { 'mini|size30': 0 } }).reason === 'Sorry, the free gift is out of stock.');
  check('gift in stock → ok', ev(gift, big, { ...online, giftStock: { 'mini|size30': 4 } }).ok);
  check('discount still applies when its gift is out', ev({ ...gift, reward: { kind: 'percent', percent: 10, applyTo: 'qualifying' } }, big, { ...online, giftStock: { 'mini|size30': 0 } }).discountCents === 3200);
  // Gift value counts when choosing the best single offer
  const giftOffer = promo({ id: 'g', name: 'Gift', ...gift, gifts: [{ productId: 'mini', name: 'Travel spray', qty: 1, value: 60 }] });
  const tenOff = promo({ id: 'ten', name: 'R10 off', reward: { kind: 'fixed', amount: 10, applyTo: 'qualifying' } });
  check('best offer counts gift value', priceCart([giftOffer, tenOff], big, online).applied.promotionId === 'g');
}

// ===========================================================================
// 8. Helpers
// ===========================================================================
check('customerKey: uid first', customerKey({ uid: 'U1', email: 'a@b.co' }) === 'uid:U1');
check('customerKey: email lower-cased', customerKey({ email: ' A@B.co ' }) === 'email:a@b.co');
check('customerKey: SA phone normalised', customerKey({ phone: '082 123 4567' }) === customerKey({ phone: '+27 82 123 4567' }));
check('customerKey: nothing → null', customerKey({}) === null);
check('redemptionId deterministic', redemptionId('ord1', 'legacy:SAVE') === redemptionId('ord1', 'legacy:SAVE'));
check('usageId safe for Firestore', !/[\/]/.test(usageId('a/b', 'phone:27')));
check('rounding: 1/3 split adds up', (() => { const r = evaluatePromotion(promo({ reward: { kind: 'fixed', amount: 10, applyTo: 'qualifying' } }), [line('a', 1, 1), line('b', 1, 1), line('c', 1, 1)], online); return r.savings.reduce((t, s) => t + s.cents, 0) === 300; })());

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
