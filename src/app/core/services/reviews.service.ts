import { Injectable, signal } from '@angular/core';
import {
  collection, addDoc, getDocs, query, where,
} from 'firebase/firestore/lite';
import { getDb } from '@core/firebase/firebase';
import { Review } from '@core/models';

/** Loads and posts product reviews (one-time read per product page). */
@Injectable({ providedIn: 'root' })
export class ReviewsService {
  readonly reviews = signal<Review[]>([]);
  readonly loading = signal(false);
  private current?: string;

  watch(productId: string): void {
    if (this.current === productId) return;
    this.stop();
    this.current = productId;
    this.loading.set(true);
    // Approved reviews only change when the admin moderates, so a one-time read
    // per visit to the product page is enough (no realtime listener).
    getDocs(
      query(
        collection(getDb(), 'reviews'),
        where('productId', '==', productId),
        where('approved', '==', true),
      ),
    ).then(
      (snap) => {
        if (this.current !== productId) return; // navigated to another product meanwhile
        const list = snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<Review, 'id'>) }));
        list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
        this.reviews.set(list);
        this.loading.set(false);
      },
      () => {
        if (this.current !== productId) return;
        this.reviews.set([]);
        this.loading.set(false);
      },
    );
  }

  stop(): void {
    this.current = undefined;
    this.reviews.set([]);
  }

  /** Submit a review for moderation. It stays hidden until an admin approves it. */
  async add(productId: string, name: string, rating: number, text: string): Promise<void> {
    const r = Math.max(1, Math.min(5, Math.round(rating)));
    await addDoc(collection(getDb(), 'reviews'), {
      productId, name: name.trim().slice(0, 60) || 'Anonymous',
      rating: r, text: text.trim().slice(0, 600), approved: false, createdAt: Date.now(),
    });
  }
}
