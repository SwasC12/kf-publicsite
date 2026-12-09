import { Injectable, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { doc, getDoc } from 'firebase/firestore/lite';
import { REFRESH_AFTER_MS, getDb, markFirstData, onRefreshHint, readCache, writeCache } from '@core/firebase/firebase';
import { CartItem, StoreSettings } from '@core/models';
import { setPlaceholderOverrides, whatsappLink, whatsappOrderText } from '@core/utils';

const DEFAULTS: StoreSettings = {
  storeOpen: true,
  deliveryEnabled: true,
  collectionEnabled: true,
  deliveryFee: 60,
  freeDeliveryThreshold: 500,
  collectionNote: 'Collection details will be arranged after your order.',
};

@Injectable({ providedIn: 'root' })
export class SettingsService {
  readonly settings = signal<StoreSettings>(DEFAULTS);
  /** Online ordering is on (the admin's open/closed switch). */
  readonly storeOpen = computed(() => this.settings().storeOpen !== false);
  /** Store WhatsApp chat link without a message ('' when no number is set). */
  readonly whatsappUrl = computed(() => whatsappLink(this.settings().whatsappNumber));

  /** wa.me link with a prefilled message ('' when no number is set). */
  waLink(text?: string): string { return whatsappLink(this.settings().whatsappNumber, text); }
  /** wa.me link: "Hi, I'd like to order <name> (<size>)". */
  waOrderLink(name: string, size?: string): string { return this.waLink(whatsappOrderText(name, size)); }
  /** "Hi, I'd like to order: …" with one line per cart item. */
  waCartLink(items: CartItem[]): string {
    if (!items.length) return this.whatsappUrl();
    const lines = items.map((i) => '- ' + i.qty + ' × ' + i.name + (i.size ? ' (' + i.size + ')' : ''));
    return this.waLink("Hi, I'd like to order:\n" + lines.join('\n'));
  }

  private loadedAt = 0;
  private inFlight = false;

  constructor() {
    // Last-known settings (placeholder images, fees) so cached product cards show
    // the right images at once; replaced by the fresh read a moment later.
    const cached = readCache<StoreSettings>('store');
    if (cached) this.apply(cached);
    void this.load();
    // One-time read; re-read when stale and the shopper navigates (e.g. to the
    // cart/checkout) or returns to the tab. The Worker enforces store-open/fees.
    onRefreshHint(inject(Router), () => {
      if (Date.now() - this.loadedAt > REFRESH_AFTER_MS) void this.load();
    });
  }

  private async load(): Promise<void> {
    if (this.inFlight) return;
    this.inFlight = true;
    try {
      const snap = await getDoc(doc(getDb(), 'settings', 'store'));
      if (snap.exists()) {
        const data = snap.data() as StoreSettings;
        this.apply(data);
        writeCache('store', data);
      }
      this.loadedAt = Date.now();
    } catch {
      /* keep defaults / cached */
    } finally {
      this.inFlight = false;
      markFirstData();
    }
  }

  private apply(data: StoreSettings): void {
    const s = { ...DEFAULTS, ...data };
    this.settings.set(s);
    setPlaceholderOverrides(
      s.placeholderMen, s.placeholderWomen,
      s.placeholderMen30, s.placeholderMen50, s.placeholderMen100,
      s.placeholderWomen30, s.placeholderWomen50, s.placeholderWomen100,
    );
  }

  /** Delivery fee for a given subtotal (0 if free threshold met). */
  deliveryFeeFor(subtotal: number): number {
    const s = this.settings();
    const fee = s.deliveryFee ?? 0;
    const threshold = s.freeDeliveryThreshold ?? null;
    if (threshold != null && subtotal >= threshold) return 0;
    return fee;
  }
}
