import { initializeApp, getApps, FirebaseApp } from 'firebase/app';
// Firestore Lite (plain REST, one-time reads): ~120 KB brotli smaller than the
// full SDK (no WebChannel, no pipelines/re2js). The shop doesn't need realtime
// listeners — prices, stock and store-open are re-checked by the Worker.
import { initializeFirestore, Firestore } from 'firebase/firestore/lite';
import type { Auth } from 'firebase/auth';
import { NavigationEnd, Router } from '@angular/router';
import { firebaseConfig } from '@core/firebase/firebase.config';

let app: FirebaseApp | undefined;
let db: Firestore | undefined;
let authPromise: Promise<Auth> | undefined;

function getApp(): FirebaseApp {
  if (!app) app = getApps()[0] ?? initializeApp(firebaseConfig);
  return app;
}

export function getDb(): Firestore {
  if (!db) db = initializeFirestore(getApp(), { ignoreUndefinedProperties: true });
  return db;
}

/**
 * Firebase Auth, loaded on demand (its own lazy chunk). Resolves once the
 * persisted session has been restored, so `currentUser` is accurate.
 */
export function getAuthInstance(): Promise<Auth> {
  if (!authPromise) {
    authPromise = import('firebase/auth')
      .then(async (m) => {
        const a = m.getAuth(getApp());
        await a.authStateReady();
        return a;
      })
      .catch((e) => { authPromise = undefined; throw e; });
  }
  return authPromise;
}

// ---- Start-up ordering --------------------------------------------------------
// If Firebase Auth is initialised in the same tick as Firestore, Firestore waits
// for Auth to restore the session (an accounts:lookup / token refresh round trip,
// 0.5–1.5 s) before it opens ANY listener — including the public catalogue. The
// AuthService therefore waits for the first catalogue data (or a short timeout).
let resolveFirstData: (() => void) | undefined;
export const firstDataLoaded = new Promise<void>((r) => (resolveFirstData = r));
/** Called by the catalogue services on their first snapshot (or error). */
export function markFirstData(): void { resolveFirstData?.(); }

// ---- Refreshing one-time reads --------------------------------------------------
/** Re-read catalogue data when it is older than this and the shopper comes back / navigates. */
export const REFRESH_AFTER_MS = 60_000;

/**
 * Calls `cb` when the tab becomes visible again or the router finishes a
 * navigation. Services pass a callback that re-reads only if their data is stale.
 */
export function onRefreshHint(router: Router, cb: () => void): void {
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') cb();
    });
  }
  router.events.subscribe((e) => { if (e instanceof NavigationEnd) cb(); });
}

// ---- Tiny localStorage cache for the public catalogue -------------------------
// Repeat visitors see the last-known products/banners instantly; the live
// Firestore snapshot replaces them a moment later. Never used for anything the
// server trusts (prices/stock are re-checked by /api/quote and /api/place-order).
const CACHE_PREFIX = 'kf.cache.';
const CACHE_MAX_AGE = 7 * 24 * 3600 * 1000;

export function readCache<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(CACHE_PREFIX + key);
    if (!raw) return null;
    const { t, v } = JSON.parse(raw) as { t: number; v: T };
    return Date.now() - t < CACHE_MAX_AGE ? v : null;
  } catch {
    return null;
  }
}

export function writeCache(key: string, value: unknown): void {
  try {
    localStorage.setItem(CACHE_PREFIX + key, JSON.stringify({ t: Date.now(), v: value }));
  } catch {
    /* quota / private mode — ignore */
  }
}
