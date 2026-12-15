import { Component, inject, signal } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { AuthService } from '@core/services/auth.service';
import { SeoService } from '@core/services/seo.service';

/** Landing page for the verification link in our email: /verify-email?token=… */
@Component({
  selector: 'app-verify-email',
  standalone: true,
  imports: [RouterLink],
  styleUrl: './reset-password.component.scss',
  template: `
    <div class="auth-card reveal">
      <h1 class="auth-title">Verify your email</h1>
      @switch (state()) {
        @case ('working') { <p class="auth-sub">Confirming your email…</p> }
        @case ('done') {
          <p class="alert success">Your email is verified. You're all set to shop.</p>
          <a class="btn primary big" [routerLink]="next()">{{ next() === '/checkout' ? 'Continue to checkout' : 'Go to my account' }}</a>
        }
        @default {
          <p class="alert error" role="alert">{{ error() }}</p>
          <a class="btn primary big" routerLink="/account">Sign in to get a new link</a>
        }
      }
    </div>`,
})
export class VerifyEmailComponent {
  private route = inject(ActivatedRoute);
  private auth = inject(AuthService);
  readonly state = signal<'working' | 'done' | 'error'>('working');
  readonly error = signal('That verification link is invalid or has expired.');
  readonly next = signal('/account');

  constructor() {
    inject(SeoService).page('Verify email');
    const token = this.route.snapshot.queryParamMap.get('token') || '';
    // the token has been read: take it out of the address bar and history
    try { if (token) history.replaceState(null, '', location.pathname); } catch { /* ignore */ }
    void this.verify(token);
  }

  private async verify(token: string): Promise<void> {
    if (!/^[a-f0-9]{64}$/i.test(token)) { this.state.set('error'); return; }
    try {
      const res = await fetch('/api/verify-email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        this.error.set(data.error || 'Could not verify your email. Please ask for a new link.');
        this.state.set('error');
        return;
      }
      this.next.set(data.next === '/checkout' ? '/checkout' : '/account');
      this.state.set('done');
      // Refresh the signed-in session (if any) so the app sees emailVerified now.
      await this.auth.reloadUser().catch(() => {});
    } catch {
      this.error.set('Could not reach the shop. Check your connection and try the link again.');
      this.state.set('error');
    }
  }
}
