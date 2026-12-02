import { Injectable, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { collection, getDocs, query, where } from 'firebase/firestore/lite';
import { REFRESH_AFTER_MS, getDb, markFirstData, onRefreshHint, readCache, writeCache } from '@core/firebase/firebase';
import { Product } from '@core/models';

@Injectable({ providedIn: 'root' })
export class ProductsService {
  readonly products = signal<Product[]>([]);
  readonly loading = signal(true);
  readonly error = signal<string | null>(null);

  private loadedAt = 0;
  private inFlight = false;

  constructor() {
    // Show the last-known catalogue straight away on repeat visits; the fresh
    // read below replaces it a moment later.
    const cached = readCache<Product[]>('products');
    if (cached?.length) {
      this.products.set(cached);
      this.loading.set(false);
    }
    void this.load();
    // One-time read (no realtime listener): re-read when stale and the shopper
    // navigates or returns to the tab, so stock/prices stay reasonably fresh.
    onRefreshHint(inject(Router), () => {
      if (Date.now() - this.loadedAt > REFRESH_AFTER_MS) void this.load();
    });
  }

  private async load(): Promise<void> {
    if (this.inFlight) return;
    this.inFlight = true;
    try {
      const snap = await getDocs(query(collection(getDb(), 'products'), where('active', '==', true)));
      const list = snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<Product, 'id'>) }));
      list.sort((a, b) => a.name.localeCompare(b.name));
      this.products.set(list);
      this.error.set(null);
      this.loadedAt = Date.now();
      writeCache('products', list);
    } catch {
      if (!this.products().length) this.error.set('Could not load products. Please try again later.');
    } finally {
      this.inFlight = false;
      this.loading.set(false);
      markFirstData();
    }
  }

  byId(id: string): Product | undefined {
    return this.products().find((p) => p.id === id);
  }
}
