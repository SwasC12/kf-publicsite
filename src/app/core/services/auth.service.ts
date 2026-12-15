import { Injectable, computed, inject, signal } from '@angular/core';
// Firebase Auth is code-split: it is only loaded after the catalogue (or when a
// page needs it), keeping ~80 KB out of the start-up bundle.
import type { User } from 'firebase/auth';
const fbAuth = () => import('firebase/auth');
import { NavigationStart, Router } from '@angular/router';
import { firstDataLoaded, getAuthInstance } from '@core/firebase/firebase';

/** Pages that only read the public catalogue (Auth can start a little later). */
function isBrowsePath(url: string): boolean {
  const p = url.split(/[?#]/)[0];
  return p === '/' || p === '' || p.startsWith('/product/') || /^\/(about|shipping|faq|contact|terms|privacy|saved)$/.test(p);
}

@Injectable({ providedIn: 'root' })
export class AuthService {
  readonly user = signal<User | null>(null);
  readonly ready = signal(false);
  readonly busy = signal(false);
  readonly error = signal<string | null>(null);

  readonly isLoggedIn = computed(() => !!this.user());

  private started = false;

  constructor() {
    // Starting Auth in the same tick as Firestore makes Firestore wait for the
    // session restore (accounts:lookup / token refresh) before loading the
    // catalogue. On the shop/product pages, start Auth once the first catalogue
    // data is in (or after 2.5 s); on account/cart/checkout pages, or as soon as
    // the shopper navigates to one, start it right away.
    const path = typeof location !== 'undefined' ? location.pathname : '/';
    if (!isBrowsePath(path)) {
      this.start();
    } else {
      void Promise.race([firstDataLoaded, new Promise((r) => setTimeout(r, 2500))]).then(() => this.start());
      const sub = inject(Router).events.subscribe((e) => {
        if (this.started) { sub.unsubscribe(); return; }
        if (e instanceof NavigationStart && !isBrowsePath(e.url)) { this.start(); sub.unsubscribe(); }
      });
    }
  }

  /** Subscribe to Firebase Auth (idempotent). */
  start(): void {
    if (this.started) return;
    this.started = true;
    void Promise.all([fbAuth(), getAuthInstance()]).then(([m, auth]) => {
      m.onAuthStateChanged(auth, (u) => {
        this.user.set(u);
        this.ready.set(true);
      });
    }).catch(() => {
      this.started = false; // e.g. offline chunk load — allow a later retry
      this.ready.set(true);
    });
  }

  async signUp(name: string, email: string, password: string): Promise<boolean> {
    this.start();
    return this.run(async () => {
      const [m, auth] = await Promise.all([fbAuth(), getAuthInstance()]);
      const cred = await m.createUserWithEmailAndPassword(auth, email.trim(), password);
      if (name.trim()) await m.updateProfile(cred.user, { displayName: name.trim() });
      // Buying needs a verified email, so send the link straight away.
      await this.sendVerification(cred.user).catch(() => {});
    });
  }

  async signIn(email: string, password: string): Promise<boolean> {
    this.start();
    return this.run(async () => {
      const [m, auth] = await Promise.all([fbAuth(), getAuthInstance()]);
      await m.signInWithEmailAndPassword(auth, email.trim(), password);
    });
  }

  /** Send (or resend) the Firebase verification email for the signed-in user. */
  async sendVerificationEmail(): Promise<boolean> {
    const u = this.user();
    if (!u) return false;
    this.busy.set(true);
    this.error.set(null);
    try {
      await this.sendVerification(u);
      return true;
    } catch {
      if (!this.error()) this.error.set('Could not send the verification email. Please try again shortly.');
      return false;
    } finally {
      this.busy.set(false);
    }
  }

  /**
   * Firebase verification email. The link brings the shopper back to the shop
   * (checkout if they were on their way there); if the continue URL is refused
   * (e.g. a domain not on the Firebase authorised list) the plain link is sent.
   */
  private async sendVerification(u: User): Promise<void> {
    const m = await fbAuth();
    const toCheckout = location.pathname.startsWith('/checkout') ||
      new URLSearchParams(location.search).get('return') === '/checkout';
    const back = toCheckout ? '/checkout' : '/account';
    // Our Worker sends the email (SES, our own template with a real button).
    // Firebase's built-in mailer is only the fallback if the Worker can't.
    try {
      const res = await fetch('/api/request-verification', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + (await u.getIdToken()) },
        body: JSON.stringify({ next: back }),
      });
      if (res.ok) return;
      if (res.status === 429 || res.status === 401) {
        const data = await res.json().catch(() => ({}));
        this.error.set(data?.error || 'Please wait a minute before asking again.');
        throw new Error('verification-throttled');
      }
    } catch (e: any) {
      if (e?.message === 'verification-throttled') throw e;
      /* network / worker down: fall back to Firebase below */
    }
    try {
      await m.sendEmailVerification(u, { url: location.origin + back });
    } catch (e: any) {
      if (String(e?.code || '').includes('too-many-requests')) {
        this.error.set('We just sent you a link — please wait a minute before asking again.');
        throw e;
      }
      await m.sendEmailVerification(u);
    }
  }

  /** Re-read the user record (e.g. after clicking the verification link). */
  async reloadUser(): Promise<void> {
    const auth = await getAuthInstance();
    const current = auth.currentUser;
    if (!current) return;
    try {
      await current.reload();
      // Bounce the signal so anything watching it re-runs.
      this.user.set(null);
      this.user.set(auth.currentUser);
    } catch {
      /* ignore */
    }
  }

  async resetPassword(email: string): Promise<boolean> {
    this.busy.set(true);
    this.error.set(null);
    try {
      const res = await fetch('/api/request-password-reset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: email.trim() }),
      });
      if (res.status === 429) {
        this.error.set('Too many reset requests. Please try again later.');
        return false;
      }
      return true;
    } catch {
      this.error.set('Could not send the reset email. Please try again.');
      return false;
    } finally {
      this.busy.set(false);
    }
  }

  async signOut(): Promise<void> {
    const [m, auth] = await Promise.all([fbAuth(), getAuthInstance()]);
    await m.signOut(auth);
  }

  private async run(fn: () => Promise<void>): Promise<boolean> {
    this.busy.set(true);
    this.error.set(null);
    try {
      await fn();
      return true;
    } catch (e: any) {
      const c = e?.code ?? '';
      this.error.set(
        c.includes('email-already-in-use') ? 'That email already has an account — sign in instead.'
        : c.includes('weak-password') ? 'Password should be at least 6 characters.'
        : c.includes('invalid-email') ? 'That email address looks invalid.'
        : c.includes('invalid-credential') || c.includes('wrong-password') || c.includes('user-not-found') ? 'Wrong email or password.'
        : 'Something went wrong. Please try again.',
      );
      return false;
    } finally {
      this.busy.set(false);
    }
  }
}
