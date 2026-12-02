import { Injectable, signal } from '@angular/core';
import { getAuthInstance } from '@core/firebase/firebase';
import { CartItem, DeliveryMethod, PriceQuote } from '@core/models';

/**
 * Prices the cart on the server (POST /api/quote) with the shared promotion
 * engine: automatic offers, the entered code, per-line savings, free gifts and
 * "add 1 more…" hints. The cart and checkout show exactly these numbers.
 *
 * If the call fails the quote is null and `failed` is set: pages then show
 * plain prices without promotions. Checkout is never blocked — the Worker
 * prices the order again when it is placed.
 */
@Injectable({ providedIn: 'root' })
export class QuoteService {
  readonly quote = signal<PriceQuote | null>(null);
  readonly loading = signal(false);
  readonly failed = signal(false);

  private timer: ReturnType<typeof setTimeout> | null = null;
  private seq = 0;
  private lastKey = '';

  /** Ask for a fresh quote ~250 ms after the last change (cart, code, delivery method, sign-in). */
  request(items: CartItem[], code: string, method: DeliveryMethod, uid: string | null): void {
    if (this.timer) clearTimeout(this.timer);
    const body = {
      items: items.map((i) => ({ productId: i.productId, sizeKey: i.sizeKey || '', qty: i.qty })),
      code: code || undefined,
      deliveryMethod: method,
    };
    const key = JSON.stringify(body) + '|' + (uid || '');
    if (!items.length) {
      this.seq++;
      this.lastKey = key;
      this.quote.set(null);
      this.failed.set(false);
      this.loading.set(false);
      return;
    }
    // Nothing changed since the last good answer.
    if (key === this.lastKey && this.quote() && !this.loading()) return;
    const n = ++this.seq;
    this.loading.set(true);
    this.timer = setTimeout(() => void this.fetchQuote(body, key, n), 250);
  }

  private async fetchQuote(body: unknown, key: string, n: number): Promise<void> {
    try {
      const user = (await getAuthInstance()).currentUser;
      const token = user ? await user.getIdToken().catch(() => '') : '';
      const res = await fetch('/api/quote', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => null);
      if (n !== this.seq) return; // a newer request is on its way
      if (!res.ok || !data || typeof data.total !== 'number') throw new Error('quote failed');
      this.quote.set(data as PriceQuote);
      this.lastKey = key;
      this.failed.set(false);
    } catch {
      if (n !== this.seq) return;
      this.quote.set(null);
      this.lastKey = '';
      this.failed.set(true);
    } finally {
      if (n === this.seq) this.loading.set(false);
    }
  }

  /** Saving on one cart line, rand (0 when none). */
  lineSaving(productId: string, sizeKey?: string | null): number {
    const q = this.quote();
    if (!q) return 0;
    return q.lineSavings
      .filter((s) => s.productId === productId && (s.sizeKey || '') === (sizeKey || ''))
      .reduce((t, s) => t + s.amount, 0);
  }
}
