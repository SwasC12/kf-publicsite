import { Component, effect, inject, signal } from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { AuthService } from '@core/services/auth.service';
import { CustomerService } from '@core/services/customer.service';
import { ReferralService } from '@core/services/referral.service';
import { EmailService } from '@core/services/email.service';
import { IconComponent } from '@shared/components/icon/icon.component';
import { Address, emptyAddress } from '@core/models';
import { SA_PROVINCES, formatPrice, isValidEmail } from '@core/utils';
import { getAuthInstance } from '@core/firebase/firebase';

@Component({
  selector: 'app-account',
  standalone: true,
  imports: [FormsModule, RouterLink, IconComponent, NgTemplateOutlet],
  templateUrl: './account.component.html',
  styleUrl: './account.component.scss',
})
export class AccountComponent {
  readonly auth = inject(AuthService);
  readonly cust = inject(CustomerService);
  readonly referral = inject(ReferralService);
  private emailSvc = inject(EmailService);
  private router = inject(Router);
  private route = inject(ActivatedRoute);

  readonly mode = signal<'in' | 'up'>('in');
  readonly showPw = signal(false);
  name = ''; email = ''; password = '';

  pName = ''; pPhone = '';
  billing: Address = emptyAddress();
  delivery: Address = emptyAddress();
  sameAsBilling = false;
  readonly saved = signal(false);

  // Order history: tap an order to see its items and totals.
  readonly openOrder = signal<string | null>(null);
  toggleOrder(id: string): void { this.openOrder.update((cur) => (cur === id ? null : id)); }
  lineTotal(i: { price: number; qty: number }): number { return (Number(i.price) || 0) * (Number(i.qty) || 0); }
  itemsTotal(o: { subtotal?: number | null; items: { price: number; qty: number }[] }): number {
    return o.subtotal != null ? Number(o.subtotal) : o.items.reduce((s, i) => s + this.lineTotal(i), 0);
  }
  addressText(a: { line1?: string; line2?: string; city?: string; province?: string; postalCode?: string } | null | undefined): string {
    return a ? [a.line1, a.line2, a.city, a.province, a.postalCode].filter((x) => !!(x && String(x).trim())).join(', ') : '';
  }
  readonly resetSent = signal(false);
  readonly verifySent = signal(false);
  readonly verifyPending = signal(false);

  // Sign-up: email format check + newsletter opt-in (unticked by default, POPIA).
  newsletter = false;
  readonly emailTouched = signal(false);
  private readonly submitted = signal(false);
  emailError(): string | null {
    if (this.mode() !== 'up' || (!this.emailTouched() && !this.submitted())) return null;
    return isValidEmail(this.email) ? null : 'Please enter a valid email address, e.g. name@example.com.';
  }

  // Account page newsletter toggle (saved immediately).
  readonly nlSaving = signal(false);
  readonly nlSaved = signal(false);
  readonly nlFailed = signal(false);
  async toggleNewsletter(ev: Event): Promise<void> {
    const box = ev.target as HTMLInputElement;
    this.nlSaving.set(true);
    this.nlSaved.set(false);
    this.nlFailed.set(false);
    const ok = await this.cust.setNewsletter(box.checked);
    this.nlSaving.set(false);
    if (ok) {
      this.nlSaved.set(true);
      setTimeout(() => this.nlSaved.set(false), 2500);
    } else {
      box.checked = !box.checked;
      this.nlFailed.set(true);
    }
  }
  readonly refCopied = signal(false);

  readonly provinces: string[] = SA_PROVINCES;
  price = formatPrice;

  constructor() {
    // Arriving from the newsletter popup: open the sign-up form with the newsletter box ticked.
    if (this.route.snapshot.queryParamMap.get('join') === 'newsletter' && !this.auth.isLoggedIn()) {
      this.mode.set('up');
      this.newsletter = true;
    }
    effect(() => {
      const p = this.cust.profile();
      if (p) {
        this.pName = p.name; this.pPhone = p.phone;
        this.billing = { ...p.billing };
        this.delivery = { ...p.delivery };
        this.sameAsBilling = JSON.stringify(p.billing) === JSON.stringify(p.delivery);
      }
    });
    // Always show fresh statuses/tracking when the account page opens.
    if (this.auth.isLoggedIn()) {
      void this.cust.refresh();
      void this.referral.load();
    }
  }

  toggle(): void {
    this.mode.update((m) => (m === 'in' ? 'up' : 'in'));
    this.auth.error.set(null);
    this.resetSent.set(false);
  }

  copyRef(code: string): void {
    navigator.clipboard?.writeText(code).then(
      () => { this.refCopied.set(true); setTimeout(() => this.refCopied.set(false), 1800); },
      () => {},
    );
  }

  async verifyEmail(): Promise<void> {
    const ok = await this.auth.sendVerificationEmail();
    if (ok) this.verifySent.set(true);
  }

  async refreshVerify(): Promise<void> {
    this.verifyPending.set(false);
    await this.auth.reloadUser();
    if (this.auth.user()?.emailVerified) {
      this.verifySent.set(false);
      await this.cust.refresh();
      this.afterAuth(); // back to checkout if that's where they were going
    } else {
      this.verifyPending.set(true);
    }
  }

  async forgot(): Promise<void> {
    if (!this.email.trim()) {
      this.auth.error.set('Enter your email address first.');
      return;
    }
    const ok = await this.auth.resetPassword(this.email);
    if (ok) this.resetSent.set(true);
  }

  async submit(): Promise<void> {
    if (this.mode() === 'in') {
      const ok = await this.auth.signIn(this.email, this.password);
      if (ok) this.afterAuth();
    } else {
      this.submitted.set(true);
      if (!isValidEmail(this.email)) return;
      const ok = await this.auth.signUp(this.name, this.email, this.password);
      if (ok) {
        // Create the profile now (name + email + newsletter choice), so the shop
        // knows who signed up even before they place an order.
        const cu = (await getAuthInstance()).currentUser;
        if (cu?.uid) await this.cust.createProfile(cu.uid, this.name, cu.email || this.email, this.newsletter);
        this.verifySent.set(!this.auth.error()); // only claim "sent" if it really was
        // The welcome email follows once they verify their address (sent by the Worker).
        this.afterAuth();
      }
    }
  }

  private afterAuth(): void {
    const back = this.route.snapshot.queryParamMap.get('return');
    if (back && back.startsWith('/')) this.router.navigateByUrl(back);
  }

  onSame(): void { if (this.sameAsBilling) this.delivery = { ...this.billing }; }

  async save(): Promise<void> {
    if (this.sameAsBilling) this.delivery = { ...this.billing };
    const ok = await this.cust.save({ name: this.pName, phone: this.pPhone, billing: this.billing, delivery: this.delivery });
    if (ok) { this.saved.set(true); setTimeout(() => this.saved.set(false), 2500); }
  }

  async signOut(): Promise<void> { await this.auth.signOut(); }
  date(ms: number): string { return new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }); }
}
