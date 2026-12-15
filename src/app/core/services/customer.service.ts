import { Injectable, effect, inject, signal } from '@angular/core';
import { doc, getDoc, setDoc } from 'firebase/firestore/lite';
import { getDb } from '@core/firebase/firebase';
import { AuthService } from '@core/services/auth.service';
import { Address, CustomerProfile, Order, emptyAddress } from '@core/models';

@Injectable({ providedIn: 'root' })
export class CustomerService {
  private auth = inject(AuthService);

  readonly profile = signal<CustomerProfile | null>(null);
  readonly orders = signal<Order[]>([]);
  readonly saving = signal(false);

  constructor() {
    // Load/refresh the profile + order history whenever the signed-in user changes.
    effect(() => {
      const u = this.auth.user();
      this.orders.set([]);
      if (!u) {
        this.profile.set(null);
        return;
      }
      void this.loadProfile(u.uid, u.email ?? '', u.displayName ?? '');
      void this.loadOrders();
    });
  }

  /** Re-fetch the order history (e.g. after returning from checkout). */
  async refresh(): Promise<void> {
    await this.loadOrders();
  }

  private async loadProfile(uid: string, email: string, name: string): Promise<void> {
    const base: CustomerProfile = { uid, name, email, phone: '', billing: emptyAddress(), delivery: emptyAddress(), updatedAt: 0 };
    try {
      const snap = await getDoc(doc(getDb(), 'customers', uid));
      // Defaults first: a profile may hold only the newsletter choice so far.
      const stored = snap.exists() ? (snap.data() as Partial<CustomerProfile>) : {};
      this.profile.set({ ...base, ...stored, uid, ...this.newsletterFor(uid) });
    } catch {
      this.profile.set({ ...base, ...this.newsletterFor(uid) });
    }
  }

  private newsletterFor(uid: string): Partial<CustomerProfile> {
    const n = this.lastNewsletter;
    return n && n.uid === uid ? { newsletter: n.newsletter, newsletterAt: n.newsletterAt } : {};
  }

  /**
   * Order history comes from the Worker, which verifies the signed-in user and
   * also links orders that were placed with the same email before signing in.
   * This avoids trusting (or indexing) the orders collection from the browser.
   */
  private async loadOrders(): Promise<void> {
    const u = this.auth.user();
    if (!u) {
      this.orders.set([]);
      return;
    }
    try {
      const token = await u.getIdToken();
      const res = await fetch('/api/my-orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: '{}',
      });
      const data = await res.json().catch(() => ({}));
      const list = Array.isArray(data.orders) ? (data.orders as Order[]) : [];
      list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      this.orders.set(list);
    } catch {
      /* keep whatever we already have */
    }
  }

  async save(data: { name: string; phone: string; billing: Address; delivery: Address }): Promise<boolean> {
    const u = this.auth.user();
    if (!u) return false;
    this.saving.set(true);
    try {
      const payload: CustomerProfile = {
        uid: u.uid,
        name: data.name,
        email: u.email ?? '',
        phone: data.phone,
        billing: data.billing,
        delivery: data.delivery,
        updatedAt: Date.now(),
      };
      // Merge so the newsletter choice (and its timestamp) is kept.
      await setDoc(doc(getDb(), 'customers', u.uid), payload, { merge: true });
      const cur = this.profile();
      this.profile.set({ ...payload, newsletter: cur?.newsletter, newsletterAt: cur?.newsletterAt });
      return true;
    } catch {
      return false;
    } finally {
      this.saving.set(false);
    }
  }

  /**
   * Records the newsletter opt-in/out on customers/{uid} with the time of the
   * choice (POPIA consent record). `uid` defaults to the signed-in user (pass it
   * right after sign-up, before the auth signal has caught up).
   */
  /** The last choice written this session (a profile read in flight may predate it). */
  private lastNewsletter: { uid: string; newsletter: boolean; newsletterAt: number } | null = null;

  /** Right after sign-up: name, email and the newsletter choice in one write. */
  async createProfile(uid: string, name: string, email: string, newsletter: boolean): Promise<boolean> {
    const now = Date.now();
    const data: Record<string, unknown> = { uid, newsletter, newsletterAt: now, updatedAt: now };
    if (name.trim()) data['name'] = name.trim().slice(0, 120);
    if (email) data['email'] = email; // must equal the account email (Firestore rule)
    try {
      await setDoc(doc(getDb(), 'customers', uid), data, { merge: true });
      this.lastNewsletter = { uid, newsletter, newsletterAt: now };
      return true;
    } catch {
      // Fall back to the newsletter-only write so the consent record is never lost.
      return this.setNewsletter(newsletter, uid);
    }
  }

  async setNewsletter(optIn: boolean, uid?: string): Promise<boolean> {
    const id = uid || this.auth.user()?.uid;
    if (!id) return false;
    const now = Date.now();
    try {
      await setDoc(doc(getDb(), 'customers', id), { uid: id, newsletter: optIn, newsletterAt: now }, { merge: true });
      this.lastNewsletter = { uid: id, newsletter: optIn, newsletterAt: now };
      const cur = this.profile();
      if (cur && cur.uid === id) this.profile.set({ ...cur, newsletter: optIn, newsletterAt: now });
      return true;
    } catch {
      return false;
    }
  }
}
