export function formatPrice(v: number | null | undefined): string {
  if (v == null) return '—';
  return 'R' + Number(v).toFixed(2).replace(/\.00$/, '');
}

import { Product, ProductSize, ProductSizeKey, PRODUCT_SIZE_KEYS } from '@core/models';

export interface SizeOption { key: ProductSizeKey; size: ProductSize; }

export function sizeOptions(p: Product): SizeOption[] {
  const out: SizeOption[] = [];
  if (p.sizes) {
    for (const key of PRODUCT_SIZE_KEYS) {
      const size = p.sizes[key];
      if (size && Number(size.price) > 0) out.push({ key, size });
    }
  }
  if (out.length) return out;
  if (Number(p.price) > 0) {
    out.push({
      key: 'size30',
      size: {
        size: p.size || 'Default',
        price: p.price,
        salePrice: p.salePrice,
        cost: p.cost,
        stockQty: p.stockQty,
        inStock: p.inStock,
        imageUrl: p.imageUrl,
      },
    });
  }
  return out;
}

export function sizeEffectivePrice(s: ProductSize): number {
  return s.salePrice != null && Number(s.salePrice) > 0 && Number(s.salePrice) < Number(s.price)
    ? Number(s.salePrice) : Number(s.price) || 0;
}

export function sizeOnSale(s: ProductSize): boolean {
  return s.salePrice != null && Number(s.salePrice) > 0 && Number(s.salePrice) < Number(s.price);
}

export function fromPrice(p: Product): number {
  const opts = sizeOptions(p);
  return opts.length ? Math.min(...opts.map((o) => sizeEffectivePrice(o.size))) : Number(p.price) || 0;
}

export function defaultSizeKey(p: Product): ProductSizeKey | undefined {
  return sizeOptions(p)[0]?.key;
}

export function sizeImage(p: Product, s: ProductSize): string {
  return optimizedImage(s.imageUrl || p.imageUrl || placeholderFor(p.gender, s.size), 900);
}

export function sizeAvailable(s: ProductSize): boolean {
  return !!s.inStock && (s.stockQty == null || Number(s.stockQty) > 0);
}

export const SA_PROVINCES = [
  'Eastern Cape', 'Free State', 'Gauteng', 'KwaZulu-Natal', 'Limpopo',
  'Mpumalanga', 'Northern Cape', 'North West', 'Western Cape',
];

/** South African mobile/landline: 0XXXXXXXXX or +27XXXXXXXXX. */
export function isValidPhone(v: string): boolean {
  const digits = v.replace(/[^\d+]/g, '');
  return /^(\+27|0)\d{9}$/.test(digits);
}

/** Basic e-mail validation — rejects obviously invalid addresses. */
export function isValidEmail(v: string): boolean {
  const s = v.trim();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
}

/** The delivery transform this app adds (recognised so it can be re-sized). */
const OWN_TRANSFORM = /^f_auto,q_auto(,c_limit)?,w_\d+$/;

/**
 * Adds sensible delivery transforms to Cloudinary URLs (auto format, auto
 * quality, capped width, never upscaled). Only touches untouched originals
 * (version segment right after /image/upload/) or URLs carrying our own
 * transform; custom transforms and other hosts (e.g. Rumi) are left alone.
 */
export function optimizedImage(url: string | undefined, width = 1200): string {
  if (!url || !url.includes('res.cloudinary.com') || !url.includes('/image/upload/')) return url || '';
  const parts = url.split('/image/upload/');
  if (parts.length !== 2) return url;
  let rest = parts[1];
  const first = rest.split('/')[0];
  if (OWN_TRANSFORM.test(first)) rest = rest.slice(first.length + 1);
  if (!/^v\d+$/.test(rest.split('/')[0])) return url;
  return parts[0] + '/image/upload/f_auto,q_auto,c_limit,w_' + width + '/' + rest;
}

/** `srcset` for a Cloudinary image at several widths; '' for other hosts (browser then uses src). */
export function imageSrcset(url: string | undefined, widths: number[]): string {
  if (!url || !widths.length) return '';
  const urls = widths.map((w) => optimizedImage(url, w));
  if (urls[0] === url) return ''; // not a transformable Cloudinary URL
  return urls.map((u, i) => `${u} ${widths[i]}w`).join(', ');
}

/** Small thumbnail (cart lines, gallery strip). */
export function thumbImage(url: string | undefined, width = 200): string {
  return optimizedImage(url, width);
}

// Optional custom placeholders (data URLs) configured in the admin Image Manager.
// When set they override the bundled default bottles. Updated by SettingsService.
let customMen = '';
let customWomen = '';
let customMen30 = '';
let customMen50 = '';
let customMen100 = '';
let customWomen30 = '';
let customWomen50 = '';
let customWomen100 = '';
export function setPlaceholderOverrides(
  men?: string, women?: string,
  men30?: string, men50?: string, men100?: string,
  women30?: string, women50?: string, women100?: string,
): void {
  customMen = men || '';
  customWomen = women || '';
  customMen30 = men30 || '';
  customMen50 = men50 || '';
  customMen100 = men100 || '';
  customWomen30 = women30 || '';
  customWomen50 = women50 || '';
  customWomen100 = women100 || '';
}

/** Branded placeholder bottle by gender when a product has no image of its own. */
export function placeholderFor(gender?: string, sizeLabel?: string): string {
  const g = (gender || '').toLowerCase();
  const isWomen = g.startsWith('w') || g.includes('lad') || g.includes('her');
  const label = (sizeLabel || '').toLowerCase();
  if (isWomen) {
    if (label.includes('30')) return customWomen30 || customWomen || 'placeholder-women.jpg';
    if (label.includes('50')) return customWomen50 || customWomen || 'placeholder-women.jpg';
    if (label.includes('100')) return customWomen100 || customWomen || 'placeholder-women.jpg';
    return customWomen || 'placeholder-women.jpg';
  }
  if (label.includes('30')) return customMen30 || customMen || 'placeholder-men.jpg';
  if (label.includes('50')) return customMen50 || customMen || 'placeholder-men.jpg';
  if (label.includes('100')) return customMen100 || customMen || 'placeholder-men.jpg';
  return customMen || 'placeholder-men.jpg';
}

/** True for a usable custom image (not blank, not Rumi's generic cover). */
export function isCustomImage(url?: string): boolean {
  return !!url && !url.includes('rumifragrances.co.za');
}

/** The image to show for a product: its own, else the branded gender placeholder. */
export function productImage(p: { imageUrl?: string; gender?: string }): string {
  const url = isCustomImage(p.imageUrl) ? p.imageUrl! : placeholderFor(p.gender);
  return optimizedImage(url, 600);
}

/** Card image widths + sizes (2 cols mobile, 3 tablet, 4 desktop; max content ~1200px). */
export const CARD_WIDTHS = [300, 450, 600, 900];
export const CARD_SIZES = '(min-width: 1100px) 290px, (min-width: 768px) 33vw, 50vw';

// ---- Names & "inspired by" labels ----------------------------------------------
const INSPIRED_PREFIX = /^\s*inspired\s+by[\s:\-–—]*/i;

/** The product's name for titles, without a leading "Inspired by". */
export function displayName(p: { name?: string }): string {
  const n = String(p.name || '').trim();
  return n.replace(INSPIRED_PREFIX, '').trim() || n;
}

/** What the scent is inspired by: `inspiredBy`, else the cleaned product name. */
export function inspiredByOf(p: { name?: string; inspiredBy?: string }): string {
  const ib = String(p.inspiredBy || '').replace(INSPIRED_PREFIX, '').trim();
  return ib || displayName(p);
}

// ---- WhatsApp -------------------------------------------------------------------
/** wa.me link for a store number (digits only); '' when no number is set. */
export function whatsappLink(number: string | undefined, text?: string): string {
  let digits = String(number || '').replace(/\D/g, '');
  if (digits.length === 10 && digits.startsWith('0')) digits = '27' + digits.slice(1);
  if (!digits) return '';
  return 'https://wa.me/' + digits + (text ? '?text=' + encodeURIComponent(text) : '');
}

/** "Hi, I'd like to order <name> (<size>)" */
export function whatsappOrderText(name: string, size?: string): string {
  return "Hi, I'd like to order " + name + (size ? ' (' + size + ')' : '');
}
