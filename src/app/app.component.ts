import { Component, ElementRef, NgZone, effect, inject, signal, viewChild } from '@angular/core';
import { Router, RouterOutlet, RouterLink, RouterLinkActive } from '@angular/router';
import { CartService } from '@core/services/cart.service';
import { ContentService } from '@core/services/content.service';
import { SettingsService } from '@core/services/settings.service';
import { AuthService } from '@core/services/auth.service';
import { FavoritesService } from '@core/services/favorites.service';
import { CustomerService } from '@core/services/customer.service';
import { IconComponent } from '@shared/components/icon/icon.component';

@Component({
  selector: 'app-root',
  imports: [RouterOutlet, RouterLink, RouterLinkActive, IconComponent],
  host: { '(document:keydown.escape)': 'closeMenu()' },
  templateUrl: './app.component.html',
  styleUrl: './app.component.scss',
})
export class AppComponent {
  readonly cart = inject(CartService);
  readonly content = inject(ContentService);
  readonly settings = inject(SettingsService);
  readonly auth = inject(AuthService);
  readonly fav = inject(FavoritesService);
  private readonly cust = inject(CustomerService);
  private readonly router = inject(Router);
  readonly year = new Date().getFullYear();
  readonly toast = signal<string | null>(null);
  readonly menuOpen = signal(false);
  readonly menuBtn = viewChild<ElementRef<HTMLButtonElement>>('menuBtn');
  readonly drawer = viewChild<ElementRef<HTMLElement>>('drawer');
  readonly drawerClose = viewChild<ElementRef<HTMLButtonElement>>('drawerClose');
  readonly canInstall = signal(false);
  private installEvent: any = null;
  private toastTimer: any;

  constructor() {
    effect(() => {
      const a = this.cart.lastAdd();
      if (a) {
        this.toast.set(a.name);
        clearTimeout(this.toastTimer);
        this.toastTimer = setTimeout(() => this.toast.set(null), 2600);
      }
    });
    window.addEventListener('beforeinstallprompt', (e: Event) => {
      e.preventDefault();
      this.installEvent = e;
      this.canInstall.set(true);
    });
    window.addEventListener('appinstalled', () => { this.canInstall.set(false); this.installEvent = null; });
    // Keep the page behind the mobile menu from scrolling.
    effect(() => {
      document.body.style.overflow = this.menuOpen() ? 'hidden' : '';
    });
    this.watchScrollForFab();
    this.scheduleNewsletterPopup();
  }

  // ---- Newsletter popup: once, a few seconds in, never on checkout pages, remembered when dismissed ----
  readonly nlPopup = signal(false);
  readonly nlBusy = signal(false);
  readonly nlDone = signal(false);
  readonly nlFailed = signal(false);
  private static readonly NL_KEY = 'kf.nlpopup.v1';
  private static readonly NL_QUIET_PATHS = ['/checkout', '/account', '/cart', '/reset-password', '/order-confirmed', '/track'];

  private nlSnoozed(): boolean {
    try {
      const at = Number(localStorage.getItem(AppComponent.NL_KEY) || 0);
      return !!at && Date.now() - at < 45 * 86400000;
    } catch { return false; }
  }
  private nlRemember(): void {
    try { localStorage.setItem(AppComponent.NL_KEY, String(Date.now())); } catch { /* ignore */ }
  }
  private scheduleNewsletterPopup(): void {
    if (this.nlSnoozed()) return;
    setTimeout(() => {
      const path = location.pathname;
      if (this.nlSnoozed() || this.menuOpen() || AppComponent.NL_QUIET_PATHS.some((p) => path.indexOf(p) === 0)) return;
      // Signed-in customers who already subscribed never see it.
      if (this.auth.isLoggedIn() && this.cust.profile()?.newsletter === true) return;
      this.nlPopup.set(true);
    }, 8000);
  }
  closeNewsletter(): void {
    this.nlPopup.set(false);
    this.nlRemember();
  }
  /** Signed-in: subscribe in one tap. Guests: go to sign-up with the box ticked (newsletters go to verified accounts). */
  async joinNewsletter(): Promise<void> {
    if (!this.auth.isLoggedIn()) {
      this.closeNewsletter();
      void this.router.navigate(['/account'], { queryParams: { join: 'newsletter' } });
      return;
    }
    this.nlBusy.set(true);
    this.nlFailed.set(false);
    const ok = await this.cust.setNewsletter(true);
    this.nlBusy.set(false);
    if (ok) { this.nlDone.set(true); this.nlRemember(); setTimeout(() => this.nlPopup.set(false), 2200); }
    else this.nlFailed.set(true);
  }

  /** WhatsApp button: tucked away while scrolling down (reading), back on scroll up. */
  readonly fabHidden = signal(false);
  private watchScrollForFab(): void {
    const zone = inject(NgZone);
    let lastY = window.scrollY;
    let queued = false;
    zone.runOutsideAngular(() => {
      window.addEventListener('scroll', () => {
        if (queued) return;
        queued = true;
        requestAnimationFrame(() => {
          queued = false;
          const y = window.scrollY;
          const dy = y - lastY;
          if (Math.abs(dy) < 8) return;
          lastY = y;
          // Near the top it always shows; going down past the fold hides it.
          const hide = dy > 0 && y > 160;
          if (hide !== this.fabHidden()) zone.run(() => this.fabHidden.set(hide));
        });
      }, { passive: true });
    });
  }

  openMenu(): void {
    this.menuOpen.set(true);
    setTimeout(() => this.drawerClose()?.nativeElement.focus(), 0);
  }

  closeMenu(): void {
    if (!this.menuOpen()) return;
    this.menuOpen.set(false);
    this.menuBtn()?.nativeElement.focus();
  }

  /** Keep keyboard focus inside the open drawer. */
  onDrawerKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Tab') return;
    const root = this.drawer()?.nativeElement;
    if (!root) return;
    const focusable = Array.from(
      root.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), input, select, textarea'),
    ).filter((el) => el.offsetParent !== null);
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  async installApp(): Promise<void> {
    this.menuOpen.set(false);
    if (!this.installEvent) return;
    this.installEvent.prompt();
    try { await this.installEvent.userChoice; } catch { /* ignore */ }
    this.installEvent = null;
    this.canInstall.set(false);
  }

}
