// Shared shapes for the Kauā Fragrances shop. Keep in sync with the Oil Tracker admin.


export type ProductSizeKey = 'size30' | 'size50' | 'size100';
export const PRODUCT_SIZE_KEYS: ProductSizeKey[] = ['size30', 'size50', 'size100'];
export const PRODUCT_SIZE_LABELS: Record<ProductSizeKey, string> = {
  size30: '30ml',
  size50: '50ml',
  size100: '100ml',
};

export interface ProductSize {
  size: string;
  price: number;
  salePrice?: number | null;
  cost?: number | null;
  stockQty: number | null;
  inStock: boolean;
  imageUrl?: string;
}

export interface Product {
  id: string;
  name: string;
  description?: string;
  size?: string; // e.g. "50ml"
  price: number; // ZAR
  salePrice?: number | null; // if set and < price, shown as a sale
  stockQty: number | null;
  inStock: boolean;
  active: boolean;
  imageUrl?: string;
  sizes?: Partial<Record<ProductSizeKey, ProductSize>>;
  gallery?: string[]; // extra image URLs
  category?: string;
  gender?: string; // Men | Women
  inspiredBy?: string; // the scent it is inspired by — e.g. "Tom Ford Oud Wood"
  notesTop?: string;
  notesHeart?: string;
  notesBase?: string;
  longDescription?: string;
  featured?: boolean;
  cost?: number | null; // unit cost (for profit/margin in admin)
  ratingSum?: number; // sum of all review stars (for cached average)
  ratingCount?: number; // number of reviews
  createdAt: number;
  updatedAt: number;
}

export interface Review {
  id: string;
  productId: string;
  name: string;
  rating: number; // 1–5
  text?: string;
  approved?: boolean; // shown publicly only once an admin approves
  createdAt: number;
}

export interface Address {
  line1: string;
  line2?: string;
  city: string;
  province: string;
  postalCode: string;
  country: string;
}

export function emptyAddress(): Address {
  return { line1: '', line2: '', city: '', province: '', postalCode: '', country: 'South Africa' };
}

export interface CustomerProfile {
  uid: string;
  name: string;
  email: string;
  phone: string;
  billing: Address;
  delivery: Address;
  /** Marketing opt-in (POPIA): explicit, unticked by default. */
  newsletter?: boolean;
  /** When the newsletter choice was last made (epoch ms). */
  newsletterAt?: number;
  updatedAt: number;
}

export interface OrderItem {
  productId: string;
  sizeKey?: ProductSizeKey;
  name: string;
  size?: string;
  price: number;
  qty: number;
  /** Free gift line (promotion or referral reward), price 0. */
  isGift?: boolean;
  /** This line's share of the order discount, rand. */
  discount?: number;
}

export interface OrderContact {
  name: string;
  email: string;
  phone: string;
  note?: string;
}

export type OrderStatus = 'pending' | 'paid' | 'fulfilled' | 'shipped' | 'delivered' | 'cancelled';

export type DeliveryMethod = 'delivery' | 'collection';

export interface Order {
  id: string;
  reference: string;
  uid?: string | null; // set when placed by a signed-in customer
  customer: OrderContact;
  delivery: Address;
  deliveryMethod?: DeliveryMethod;
  /** Online orders are always 'yoco'. Orders rung up on the admin POS may carry other values (cash, card…). */
  paymentMethod?: string;
  yocoCheckoutId?: string;
  deliveryFee?: number;
  subtotal?: number;
  discountCode?: string;
  discountAmount?: number;
  /** Code or promotion name behind discountAmount (order history). */
  discountLabel?: string | null;
  /** Delivery fee a promotion waived. */
  deliveryDiscount?: number;
  /** The promotion applied (one discount per sale). */
  promotions?: OrderPromotion[];
  items: OrderItem[];
  total: number;
  status: OrderStatus;
  courier?: string;
  trackingNumber?: string;
  trackingUrl?: string;
  paidAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface OrderPromotion {
  id: string;
  name: string;
  code?: string | null;
  method: 'coupon' | 'automatic';
  amount: number;
  deliveryWaived: number;
}

/** A free gift the applied promotion adds to the order. */
export interface QuoteGift {
  productId: string;
  sizeKey: string;
  name: string;
  qty: number;
  value: number;
}

/** POST /api/quote — the checkout shows exactly these numbers (the server reprices at placement). */
export interface PriceQuote {
  subtotal: number;
  /** After any free-delivery promotion. */
  deliveryFee: number;
  /** Before promotions. */
  deliveryFeeBefore: number;
  discount: number;
  total: number;
  applied: {
    name: string;
    description?: string | null;
    code: string | null;
    method: 'coupon' | 'automatic';
    discount: number;
    deliveryWaived: number;
    freeDelivery?: boolean;
    breakdown: string[];
    gifts: QuoteGift[];
  } | null;
  lineSavings: { productId: string; sizeKey: string; amount: number }[];
  gifts: QuoteGift[];
  hints: string[];
  /** Why the entered code was not applied. */
  codeError?: string;
}

export type DiscountMechanic = 'order' | 'item' | 'bundle';
export type BundleReward = 'percent' | 'fixed' | 'price' | 'free';

export interface Discount {
  code: string;
  type: 'percent' | 'fixed'; // used by 'order' and 'item' mechanics
  value: number;             // percent (0–100) or rand amount
  active: boolean;
  scope?: 'online' | 'pos' | 'both';
  minSpend?: number;
  maxUses?: number | null;
  usedCount?: number;
  expiresAt?: number | null;
  // How the discount works. Defaults to 'order' for older codes.
  mechanic?: DiscountMechanic;
  // Multi-buy / bundle ("take N") settings.
  bundleQty?: number;          // group size N
  bundleReward?: BundleReward; // how each complete group is rewarded
  bundleValue?: number;        // % off group / R off group / group price
  bundleFree?: number;         // # cheapest items free per group (reward 'free')
  bundleFreePercent?: number;  // % off those "free" items (default 100 = free; 50 = half price)
  // ---- Optional extras (absent on older codes = no effect) ----
  startsAt?: number | null;     // not valid before this (epoch ms)
  freeDelivery?: boolean;       // online delivery fee becomes 0 (no effect at the till)
  productIds?: string[] | null; // only these products count
  gender?: string | null;       // only this Product.gender (men | women | unisex, any case)
  category?: string | null;     // only this Product.category (any case)
  sizeKeys?: string[] | null;   // only these sizes (size30 | size50 | size100)
  minQty?: number | null;       // minimum number of (qualifying) items
  maxDiscount?: number | null;  // cap on the discount in rand
  oncePerCustomer?: boolean;    // online: one use per account / email (checked by the Worker)
  firstOrderOnly?: boolean;     // online: no previous paid order (checked by the Worker)
}

export interface RestockRequest {
  id: string;
  productId: string;
  productName: string;
  email: string;
  createdAt: number;
  notified: boolean;
}

export interface StoreSettings {
  storeOpen?: boolean;
  storeClosedMessage?: string;
  deliveryEnabled?: boolean;
  collectionEnabled?: boolean;
  deliveryFee?: number;
  freeDeliveryThreshold?: number | null; // subtotal >= this ships free
  collectionNote?: string;
  whatsappNumber?: string; // international, digits only, e.g. 27821234567
  contactEmail?: string;
  contactPhone?: string;
  companyName?: string;
  companyRegistration?: string;
  companyAddress?: string;
  vatNumber?: string;
  // Custom placeholder images (data URLs) set from the admin Image Manager.
  placeholderMen?: string;
  placeholderWomen?: string;
  placeholderMen30?: string;
  placeholderMen50?: string;
  placeholderMen100?: string;
  placeholderWomen30?: string;
  placeholderWomen50?: string;
  placeholderWomen100?: string;
  updatedAt?: number;
}

export interface CartItem {
  productId: string;
  sizeKey?: ProductSizeKey;
  name: string;
  size?: string;
  price: number; // effective price (sale if applicable)
  imageUrl?: string;
  qty: number;
}

// ---- CMS / editable site content ----
export interface Banner {
  id: string;
  title: string;
  subtitle?: string;
  imageUrl?: string;
  /** Optional phone artwork (shown below 768px) for banners with text baked into the image. */
  mobileImageUrl?: string;
  ctaText?: string;
  ctaLink?: string;
  active: boolean;
}

export interface SiteContent {
  announcementText?: string;
  announcementActive?: boolean;
  heroTitle?: string;
  heroSubtitle?: string;
  heroImageUrl?: string;
  heroCtaText?: string;
  heroCtaLink?: string;
  banners?: Banner[];
  featuredTitle?: string;
  updatedAt?: number;
}

/** The effective selling price (sale price if valid, else price). */
export function effectivePrice(p: Product): number {
  return p.salePrice != null && p.salePrice > 0 && p.salePrice < p.price ? p.salePrice : p.price;
}

export function isOnSale(p: Product): boolean {
  return p.salePrice != null && p.salePrice > 0 && p.salePrice < p.price;
}
