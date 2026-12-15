import { Component, DestroyRef, computed, effect, inject, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { CartService } from '@core/services/cart.service';
import { OrdersService } from '@core/services/orders.service';
import { AuthService } from '@core/services/auth.service';
import { CustomerService } from '@core/services/customer.service';
import { SettingsService } from '@core/services/settings.service';
import { QuoteService } from '@core/services/quote.service';
import { Address, DeliveryMethod, emptyAddress } from '@core/models';
import { SA_PROVINCES, formatPrice, isValidEmail, isValidPhone, thumbImage } from '@core/utils';
import { IconComponent } from '@shared/components/icon/icon.component';

type Field = 'name' | 'email' | 'phone' | 'line1' | 'city' | 'terms';

@Component({
  selector: 'app-checkout',
  standalone: true,
  imports: [FormsModule, RouterLink, IconComponent],
  templateUrl: './checkout.component.html',
  styleUrl: './checkout.component.scss',
})
export class CheckoutComponent {
  readonly cart = inject(CartService);
  readonly orders = inject(OrdersService);
  readonly auth = inject(AuthService);
  readonly settings = inject(SettingsService);
  readonly cust = inject(CustomerService);
  readonly quotes = inject(QuoteService);

  name = ''; email = ''; phone = ''; note = '';
  delivery: Address = emptyAddress();
  readonly method = signal<DeliveryMethod>('delivery');
  promo = '';
  referral = '';
  /** The code the customer applied (kept until removed; the server decides if it wins). */
  readonly code = signal('');
  readonly promoBusy = computed(() => !!this.code() && this.quotes.loading());
  /** Fields the customer has left at least once — errors only show after that (or after submit). */
  readonly touched = signal<ReadonlySet<Field>>(new Set());
  readonly submitted = signal(false);
  readonly redirecting = signal(false);
  termsAccepted = false;
  /** Marketing opt-in — unticked by default (POPIA). */
  newsletter = false;
  readonly provinces = SA_PROVINCES;

  /** Orders are placed with the signed-in account's (verified) email. */
  readonly accountEmail = computed(() => this.auth.user()?.email ?? '');
  /** Store closed: send the cart as a WhatsApp message instead. */
  readonly waCart = computed(() => this.settings.waCartLink(this.cart.items()));

  // ---- Email verification step ----
  readonly verifySent = signal(false);
  readonly verifyPending = signal(false);
  readonly checking = signal(false);
  async resendVerification(): Promise<void> {
    this.verifyPending.set(false);
    if (await this.auth.sendVerificationEmail()) this.verifySent.set(true);
  }
  async checkVerified(): Promise<void> {
    this.checking.set(true);
    this.verifyPending.set(false);
    try {
      await this.auth.reloadUser();
      if (!this.auth.user()?.emailVerified) this.verifyPending.set(true);
    } finally {
      this.checking.set(false);
    }
  }

  readonly threshold = computed(() => this.settings.settings().freeDeliveryThreshold ?? null);
  /** Server quote (one discount per sale, gifts, hints) — null when it failed: plain prices then. */
  readonly quote = this.quotes.quote;
  readonly applied = computed(() => this.quote()?.applied ?? null);
  /** Delivery fee before any promotion. */
  readonly baseFee = computed(() => {
    const q = this.quote();
    return q ? q.deliveryFeeBefore : this.method() === 'delivery' ? this.settings.deliveryFeeFor(this.cart.total()) : 0;
  });
  /** A promotion waived the delivery fee. */
  readonly freeDelivery = computed(() => (this.applied()?.deliveryWaived ?? 0) > 0);
  readonly fee = computed(() => this.quote()?.deliveryFee ?? this.baseFee());
  readonly subtotal = computed(() => this.quote()?.subtotal ?? this.cart.total());
  readonly discountAmount = computed(() => this.quote()?.discount ?? 0);
  readonly grandTotal = computed(() => this.quote()?.total ?? Math.max(0, this.cart.total() + this.fee()));
  readonly gifts = computed(() => this.quote()?.gifts ?? []);
  readonly hints = computed(() => this.quote()?.hints ?? []);
  /** What the shopper sees for the applied offer: the code, else its name. */
  readonly offerLabel = computed(() => {
    const a = this.applied();
    return a ? a.code || a.description || a.name : '';
  });
  /** The entered code is the one applied. */
  readonly codeApplied = computed(() => !!this.code() && this.applied()?.code === this.code());
  /** Why the entered code isn't applied (bad code, or a better offer already applies). */
  readonly promoError = computed(() => (this.code() && !this.quotes.loading() ? this.quote()?.codeError ?? null : null));

  saving(productId: string, sizeKey?: string | null): number {
    return this.quotes.lineSaving(productId, sizeKey);
  }

  price = formatPrice;
  thumb = thumbImage;

  constructor() {
    // One quote per change of cart, code, delivery method or signed-in account (debounced).
    effect(() => {
      const items = this.cart.items();
      const code = this.code();
      const method = this.method();
      const uid = this.auth.user()?.uid ?? null;
      untracked(() => this.quotes.request(items, code, method, uid));
    });
    // Lets global styles move floating widgets out of the way of the pay button.
    document.body.classList.add('on-checkout');
    inject(DestroyRef).onDestroy(() => document.body.classList.remove('on-checkout'));

    // Default to whichever method is enabled.
    effect(() => {
      const s = this.settings.settings();
      if (s.deliveryEnabled === false && s.collectionEnabled !== false) this.method.set('collection');
    });
    effect(() => {
      const p = this.cust.profile();
      if (p) {
        if (!this.name) this.name = p.name;
        if (!this.phone) this.phone = p.phone;
        if (!this.delivery.line1 && p.delivery.line1) this.delivery = { ...p.delivery };
      }
    });
  }

  touch(f: Field): void {
    if (this.touched().has(f)) return;
    this.touched.update((s) => new Set(s).add(f));
  }

  /** Inline validation message for a field, or null when it is fine / not yet visited. */
  error(f: Field): string | null {
    if (!this.submitted() && !this.touched().has(f)) return null;
    switch (f) {
      case 'name': return this.name.trim() ? null : 'Please enter your full name.';
      case 'email': return isValidEmail(this.accountEmail()) ? null : 'Your account has no valid email address.';
      case 'phone': return isValidPhone(this.phone) ? null : 'Enter a valid SA number, e.g. 082 123 4567.';
      case 'line1':
        return this.method() === 'collection' || this.delivery.line1.trim() ? null : 'Please enter your street address.';
      case 'city':
        return this.method() === 'collection' || this.delivery.city.trim() ? null : 'Please enter your city or town.';
      case 'terms': return this.termsAccepted ? null : 'Please accept the terms to continue.';
    }
  }

  applyPromo(): void {
    const code = this.promo.trim().toUpperCase();
    if (!code) return;
    this.promo = code;
    this.code.set(code);
  }
  clearPromo(): void { this.code.set(''); this.promo = ''; }

  feeLabel(): string {
    const f = this.settings.deliveryFeeFor(this.cart.total());
    return f === 0 || this.applied()?.freeDelivery ? 'Free' : formatPrice(f);
  }

  hasAccountAddresses(): boolean {
    const p = this.cust.profile();
    if (!p) return false;
    return !!p.billing?.line1?.trim() && !!p.billing?.city?.trim()
      && !!p.delivery?.line1?.trim() && !!p.delivery?.city?.trim();
  }

  valid(): boolean {
    const base = this.auth.isLoggedIn() && !!this.auth.user()?.emailVerified && this.hasAccountAddresses()
      && !!this.name.trim() && isValidEmail(this.accountEmail()) && isValidPhone(this.phone) && this.termsAccepted;
    if (this.method() === 'collection') return base;
    return base && !!this.delivery.line1.trim() && !!this.delivery.city.trim();
  }

  async place(): Promise<void> {
    if (this.orders.placing() || this.redirecting()) return;
    this.submitted.set(true);
    if (!this.valid()) {
      // Take the customer to the first field that needs attention.
      setTimeout(() => {
        const el = document.querySelector<HTMLElement>('.checkout-form [aria-invalid="true"]');
        el?.focus();
        el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }, 0);
      return;
    }
    // Record the marketing opt-in before leaving for Yoco (never blocks the order).
    if (this.newsletter && this.cust.profile()?.newsletter !== true) {
      await this.cust.setNewsletter(true);
    }
    const order = await this.orders.place(
      { name: this.name.trim(), email: this.accountEmail().trim(), phone: this.phone.trim(), note: this.note.trim() || undefined },
      this.delivery,
      this.cart.items(),
      this.auth.user()?.uid ?? null,
      this.method(),
      this.fee(),
      // A code the server already said can't be used is not sent (it would only
      // refuse the order). A code beaten by a better offer is harmless either way.
      this.quote()?.codeError && !this.codeApplied() ? undefined : this.code() || undefined,
      this.discountAmount(),
      this.referral.trim(),
    );
    const redirect = this.orders.redirectUrl();
    if (order && redirect && /^https:\/\//i.test(redirect)) {
      void this.cust.refresh();
      // Keep the cart until the payment is confirmed. If Yoco fails or the
      // customer cancels, their items are still there to try again.
      this.redirecting.set(true);
      window.location.href = redirect;
      return;
    }
    // Bring the error message into view (it sits above the pay button).
    setTimeout(() => document.getElementById('checkout-error')?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 0);
  }
}
