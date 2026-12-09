import { Injectable, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { doc, getDoc } from 'firebase/firestore/lite';
import { REFRESH_AFTER_MS, getDb, markFirstData, onRefreshHint, readCache, writeCache } from '@core/firebase/firebase';
import { Banner, SiteContent } from '@core/models';

@Injectable({ providedIn: 'root' })
export class ContentService {
  // Last-known banners/hero from a previous visit, so the banner image starts
  // downloading immediately instead of after the Firestore round trip.
  readonly content = signal<SiteContent>(readCache<SiteContent>('home') ?? {});
  /** True once there is something to show (cached or fetched), so the shop can
   *  choose between the banner carousel and the text hero without flashing both. */
  readonly ready = signal(readCache<SiteContent>('home') != null);

  readonly activeBanners = computed<Banner[]>(() => (this.content().banners ?? []).filter((b) => b.active));

  private loadedAt = 0;
  private inFlight = false;

  constructor() {
    void this.load();
    onRefreshHint(inject(Router), () => {
      if (Date.now() - this.loadedAt > REFRESH_AFTER_MS) void this.load();
    });
  }

  private async load(): Promise<void> {
    if (this.inFlight) return;
    this.inFlight = true;
    try {
      const snap = await getDoc(doc(getDb(), 'siteContent', 'home'));
      if (snap.exists()) {
        const data = snap.data() as SiteContent;
        this.content.set(data);
        writeCache('home', data);
      }
      this.loadedAt = Date.now();
    } catch {
      /* ignore — falls back to sensible defaults in the template */
    } finally {
      this.inFlight = false;
      this.ready.set(true);
      markFirstData();
    }
  }
}
