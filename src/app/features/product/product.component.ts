import { Component, DestroyRef, ElementRef, computed, effect, inject, signal, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink, ActivatedRoute } from '@angular/router';
import { toSignal } from '@angular/core/rxjs-interop';
import { doc, setDoc } from 'firebase/firestore/lite';
import { getDb } from '@core/firebase/firebase';
import { ProductsService } from '@core/services/products.service';
import { CartService } from '@core/services/cart.service';
import { SeoService } from '@core/services/seo.service';
import { FavoritesService } from '@core/services/favorites.service';
import { ReviewsService } from '@core/services/reviews.service';
import { IconComponent } from '@shared/components/icon/icon.component';
import { ContentService } from '@core/services/content.service';
import { Product, ProductSizeKey, effectivePrice, isOnSale } from '@core/models';
import { SettingsService } from '@core/services/settings.service';
import { formatPrice, optimizedImage, imageSrcset, thumbImage, CARD_WIDTHS, CARD_SIZES, placeholderFor, isCustomImage, productImage, sizeOptions, sizeEffectivePrice, sizeOnSale, sizeAvailable, fromPrice, displayName, inspiredByOf } from '@core/utils';

@Component({
  selector: 'app-product',
  standalone: true,
  imports: [RouterLink, IconComponent, FormsModule],
  templateUrl: './product.component.html',
  styleUrl: './product.component.scss',
})
export class ProductComponent {
  readonly svc = inject(ProductsService);
  readonly fav = inject(FavoritesService);
  private cart = inject(CartService);
  private content = inject(ContentService);
  private route = inject(ActivatedRoute);
  readonly settings = inject(SettingsService);

  title = displayName;
  inspired = inspiredByOf;

  /** Gender + category chips, never the same word twice (e.g. "Men" / "men"). */
  tags(p: Product): string[] {
    const out: string[] = [];
    for (const t of [p.gender, p.category]) {
      const v = String(t || '').trim();
      if (v && !out.some((x) => x.toLowerCase() === v.toLowerCase())) out.push(v);
    }
    return out;
  }

  /** "Hi, I'd like to order <name> (<size>)" on WhatsApp ('' without a store number). */
  waOrder(p: Product): string {
    const size = this.selectedSize()?.size;
    return this.settings.waOrderLink(displayName(p), size && size !== 'Default' ? size : undefined);
  }

  private id = toSignal(this.route.paramMap, { requireSync: true });
  readonly qty = signal(1);
  readonly activeImg = signal(0);
  readonly selectedSizeKey = signal<ProductSizeKey | undefined>(undefined);
  readonly sizes = computed(() => { const p = this.product(); return p ? sizeOptions(p) : []; });
  readonly selectedSize = computed(() => {
    const opts = this.sizes();
    return (opts.find((o) => o.key === this.selectedSizeKey()) || opts[0])?.size || null;
  });
  readonly product = computed(() => {
    const id = this.id()?.get('id');
    return id ? this.svc.products().find((p) => p.id === id) : undefined;
  });

  private seo = inject(SeoService);
  readonly reviewsSvc = inject(ReviewsService);

  notifyEmail = '';
  readonly notifying = signal(false);
  readonly notified = signal(false);

  // Review form
  revName = '';
  revText = '';
  readonly revRating = signal(5);
  readonly reviewSending = signal(false);
  readonly reviewSent = signal(false);
  /** The review form stays folded behind "Write a review" until asked for. */
  readonly reviewOpen = signal(false);
  private lastId = '';
  openReview(): void {
    this.reviewOpen.set(true);
    setTimeout(() => document.querySelector<HTMLElement>('#review-form .star-btn[aria-checked="true"]')?.focus(), 0);
  }

  readonly related = computed<Product[]>(() => {
    const p = this.product();
    if (!p) return [];
    const all = this.svc.products().filter((x) => x.id !== p.id && x.active !== false);
    const sameGender = all.filter((x) => x.gender === p.gender);
    const pool = sameGender.length >= 4 ? sameGender : all;
    return pool.slice(0, 4);
  });

  constructor() {
    effect(() => {
      const p = this.product();
      if (p) {
        this.seo.product(p);
        this.reviewsSvc.watch(p.id);
        if (p.id !== this.lastId) { this.lastId = p.id; this.reviewOpen.set(false); }
        const opts = sizeOptions(p);
        if (!opts.some((o) => o.key === this.selectedSizeKey())) {
          // Start on the first size that can actually be bought.
          this.selectedSizeKey.set((opts.find((o) => sizeAvailable(o.size)) ?? opts[0])?.key);
        }
      }
    });

    // Mobile sticky "Add to cart" bar: show it while the main buy row is off screen.
    effect((onCleanup) => {
      const el = this.buyActions()?.nativeElement;
      if (!el || typeof IntersectionObserver === 'undefined') { this.actionsVisible.set(true); return; }
      const io = new IntersectionObserver(([e]) => this.actionsVisible.set(e.isIntersecting), { threshold: 0 });
      io.observe(el);
      onCleanup(() => io.disconnect());
    });
    effect(() => document.body.classList.toggle('has-buy-bar', this.showBar()));
    inject(DestroyRef).onDestroy(() => document.body.classList.remove('has-buy-bar'));
  }

  readonly buyActions = viewChild<ElementRef<HTMLElement>>('buyActions');
  private readonly actionsVisible = signal(true);
  readonly showBar = computed(() => {
    const sz = this.selectedSize();
    const p = this.product();
    if (!p || !sz || !sizeAvailable(sz) || this.actionsVisible()) return false;
    // Closed store: the bar offers WhatsApp instead, so only when there is a number.
    return this.settings.storeOpen() || !!this.waOrder(p);
  });

  scrollToReviews(): void {
    document.getElementById('reviews')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  effSize = sizeEffectivePrice;
  saleSize = sizeOnSale;
  available = sizeAvailable;
  selectSize(key: ProductSizeKey): void {
    this.selectedSizeKey.set(key);
    this.qty.set(1);
    this.activeImg.set(0);
  }
  hasSizes(p: Product): boolean { return sizeOptions(p).length > 1; }
  startingPrice(p: Product): number { return fromPrice(p); }

  avg(p: Product): number {
    return (p.ratingCount || 0) > 0 ? (p.ratingSum || 0) / (p.ratingCount || 1) : 0;
  }
  avgRounded(p: Product): number { return Math.round(this.avg(p)); }

  async submitReview(p: Product): Promise<void> {
    if (this.reviewSending()) return;
    this.reviewSending.set(true);
    try {
      await this.reviewsSvc.add(p.id, this.revName, this.revRating(), this.revText);
      this.reviewSent.set(true);
      this.revName = ''; this.revText = ''; this.revRating.set(5);
    } catch { /* keep form */ }
    finally { this.reviewSending.set(false); }
  }

  img = productImage;
  thumb = thumbImage;
  readonly cardSizes = CARD_SIZES;
  cardSrcset(url: string): string { return imageSrcset(url, CARD_WIDTHS); }
  mainSrcset(url: string): string { return imageSrcset(url, [600, 900, 1200]); }

  async notifyMe(p: Product): Promise<void> {
    const email = this.notifyEmail.trim();
    if (!email) return;
    this.notifying.set(true);
    try {
      // id = product + email: asking twice cannot create a second request (see firestore.rules)
      await setDoc(doc(getDb(), 'restockRequests', p.id + '__' + email.toLowerCase()), {
        productId: p.id, productName: p.name, email, createdAt: Date.now(), notified: false,
      });
      this.notified.set(true);
    } catch (e) {
      // permission-denied on a repeat request means it is already recorded
      if ((e as { code?: string })?.code === 'permission-denied') this.notified.set(true);
      /* otherwise keep the form */
    } finally {
      this.notifying.set(false);
    }
  }

  price = formatPrice;
  eff = effectivePrice;
  onSale = isOnSale;

  images(p: Product): string[] {
    const imgs = [p.imageUrl, ...(p.gallery ?? [])]
      .filter((x): x is string => isCustomImage(x))
      .map((x) => optimizedImage(x, 1200));
    return imgs.length ? imgs : [optimizedImage(placeholderFor(p.gender), 1200)];
  }
  /** Image Manager slot for a gender + size, when the admin uploaded one. */
  sizeSlotImage(gender: string | undefined, sizeKey: ProductSizeKey | undefined): string | undefined {
    const c = this.content.content() as Record<string, unknown>;
    const women = String(gender || '').toLowerCase().startsWith('w');
    const suffix = sizeKey === 'size50' ? '50' : sizeKey === 'size100' ? '100' : '30';
    const value = c[(women ? 'placeholderWomen' : 'placeholderMen') + suffix];
    return typeof value === 'string' && value ? value : undefined;
  }

  mainImage(p: Product): string | undefined {
    const sel = this.selectedSize();
    // 1. the product's own image for this size
    if (sel?.imageUrl) return optimizedImage(sel.imageUrl, 1200);
    // 2. the gender + size placeholder uploaded in the admin Image Manager
    const slot = this.sizeSlotImage(p.gender, this.selectedSizeKey());
    if (slot) return optimizedImage(slot, 1200);
    // 3. the product's default image, then any gallery shot
    if (p.imageUrl) return optimizedImage(p.imageUrl, 1200);
    return this.images(p)[this.activeImg()] ?? this.images(p)[0];
  }

  inc(): void {
    const max = this.selectedSize()?.stockQty ?? 99;
    this.qty.update((q) => Math.min(max, q + 1));
  }
  dec(): void { this.qty.update((q) => Math.max(1, q - 1)); }
  add(p: Product): void {
    const max = this.selectedSize()?.stockQty ?? 99;
    this.cart.add(p, Math.max(1, Math.min(max, this.qty())), this.selectedSizeKey());
  }
  imgErr(ev: Event): void { (ev.target as HTMLImageElement).style.visibility = 'hidden'; }
}
