import { Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { CartService } from '@core/services/cart.service';
import { SettingsService } from '@core/services/settings.service';
import { QuoteService } from '@core/services/quote.service';
import { AuthService } from '@core/services/auth.service';
import { IconComponent } from '@shared/components/icon/icon.component';
import { formatPrice, thumbImage } from '@core/utils';

@Component({
  selector: 'app-cart',
  standalone: true,
  imports: [RouterLink, IconComponent],
  templateUrl: './cart.component.html',
  styleUrl: './cart.component.scss',
})
export class CartComponent {
  readonly cart = inject(CartService);
  readonly settings = inject(SettingsService);
  readonly threshold = computed(() => this.settings.settings().freeDeliveryThreshold ?? null);
  /** Set when Yoco sends the customer back after a cancelled/failed payment. */
  readonly paymentCancelled = signal(
    inject(ActivatedRoute).snapshot.queryParamMap.get('payment') === 'cancelled',
  );
  readonly quotes = inject(QuoteService);
  private readonly auth = inject(AuthService);
  /** Automatic offers on this cart (codes are entered at checkout). Null if the check failed. */
  readonly offer = computed(() => this.quotes.quote()?.applied ?? null);
  readonly offerDiscount = computed(() => this.quotes.quote()?.discount ?? 0);
  readonly gifts = computed(() => this.quotes.quote()?.gifts ?? []);
  readonly hints = computed(() => this.quotes.quote()?.hints ?? []);
  price = formatPrice;

  constructor() {
    // Re-price (debounced) whenever the cart or the signed-in account changes.
    effect(() => {
      const items = this.cart.items();
      const uid = this.auth.user()?.uid ?? null;
      untracked(() => this.quotes.request(items, '', 'delivery', uid));
    });
  }

  saving(productId: string, sizeKey?: string | null): number {
    return this.quotes.lineSaving(productId, sizeKey);
  }
  thumb = thumbImage;
  imgErr(ev: Event): void { (ev.target as HTMLImageElement).style.visibility = 'hidden'; }

  /** Store closed: the whole cart as a WhatsApp order message ('' without a store number). */
  readonly waCart = computed(() => this.settings.waCartLink(this.cart.items()));
}
