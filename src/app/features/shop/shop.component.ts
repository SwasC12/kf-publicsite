import { Component, OnDestroy, computed, effect, inject, signal } from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { RouterLink, Router, ActivatedRoute } from '@angular/router';
import { ProductsService } from '@core/services/products.service';
import { CartService } from '@core/services/cart.service';
import { ContentService } from '@core/services/content.service';
import { SeoService } from '@core/services/seo.service';
import { FavoritesService } from '@core/services/favorites.service';
import { IconComponent } from '@shared/components/icon/icon.component';
import { Product, effectivePrice, isOnSale } from '@core/models';
import { SettingsService } from '@core/services/settings.service';
import { formatPrice, optimizedImage, imageSrcset, productImage, sizeOptions, sizeEffectivePrice, sizeOnSale, sizeAvailable, fromPrice, displayName, inspiredByOf, CARD_WIDTHS, CARD_SIZES } from '@core/utils';

const NARROW_QUERY = '(max-width: 599px)';

@Component({
  selector: 'app-shop',
  standalone: true,
  imports: [RouterLink, IconComponent, NgTemplateOutlet],
  templateUrl: './shop.component.html',
  styleUrl: './shop.component.scss',
})
export class ShopComponent implements OnDestroy {
  readonly svc = inject(ProductsService);
  readonly content = inject(ContentService);
  readonly fav = inject(FavoritesService);
  readonly cart = inject(CartService);
  readonly settings = inject(SettingsService);
  private router = inject(Router);
  private route = inject(ActivatedRoute);

  /** Phone-width layout (shorter search placeholder). */
  private readonly narrowMq = typeof window !== 'undefined' ? window.matchMedia(NARROW_QUERY) : null;
  readonly narrow = signal(!!this.narrowMq?.matches);
  private readonly onNarrow = (e: MediaQueryListEvent) => this.narrow.set(e.matches);

  title = displayName;
  inspired = inspiredByOf;
  /** "Order on WhatsApp" link for a card while the store is closed ('' without a number). */
  waCard(p: Product): string {
    const opts = sizeOptions(p);
    const size = (opts.find((o) => sizeAvailable(o.size)) ?? opts[0])?.size.size;
    return this.settings.waOrderLink(displayName(p), size && size !== 'Default' ? size : undefined);
  }

  readonly search = signal('');
  readonly category = signal<'all' | string>('all');
  readonly gender = signal<'all' | string>('all');
  readonly inStockOnly = signal(false);
  readonly sort = signal<'featured' | 'newest' | 'price-asc' | 'price-desc' | 'name'>('featured');
  readonly slide = signal(0);
  readonly hoverPaused = signal(false);
  private readonly reducedMotion =
    typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  readonly userPaused = signal(this.reducedMotion);
  private timer: any;

  readonly hero = computed(() => this.content.content());
  readonly banners = computed(() => {
    const seen = new Set<string>();
    return this.content.activeBanners().filter((b) => {
      const key = [b.imageUrl || '', b.mobileImageUrl || '', b.title || '', b.subtitle || '', b.ctaText || '', b.ctaLink || ''].join('|');
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  });
  /** Some banner has its own phone artwork (phones then get a square frame). */
  readonly mobileArt = computed(() => this.banners().some((b) => !!b.mobileImageUrl));
  readonly imageOnly = computed(() =>
    this.banners().length > 0 &&
    this.banners().every((b) => !!(b.imageUrl || b.mobileImageUrl) && !b.title && !b.subtitle && !b.ctaText),
  );

  /** The shop sells men's and women's fragrances only. */
  readonly genders = computed(() => ['Men', 'Women'].filter((g) => this.svc.products().some((p) => p.gender === g)));

  readonly featured = computed(() => this.svc.products().filter((p) => p.featured));

  readonly filtered = computed<Product[]>(() => {
    const q = this.search().trim().toLowerCase();
    const cat = this.category();
    const gen = this.gender();
    const list = this.svc.products()
      .filter((p) => (cat === 'all' ? true : p.category === cat))
      .filter((p) => (gen === 'all' ? true : p.gender === gen))
      .filter((p) => (this.inStockOnly() ? p.inStock && (p.stockQty == null || p.stockQty > 0) : true))
      .filter((p) => (q
        ? p.name.toLowerCase().includes(q) || (p.inspiredBy ?? '').toLowerCase().includes(q)
        : true));
    const s = this.sort();
    const sorted = [...list];
    switch (s) {
      case 'price-asc': sorted.sort((a, b) => effectivePrice(a) - effectivePrice(b)); break;
      case 'price-desc': sorted.sort((a, b) => effectivePrice(b) - effectivePrice(a)); break;
      case 'name': sorted.sort((a, b) => displayName(a).localeCompare(displayName(b))); break;
      case 'newest': sorted.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)); break;
      case 'featured': sorted.sort((a, b) => Number(!!b.featured) - Number(!!a.featured)); break;
    }
    return sorted;
  });

  // ---- Pagination: show a page at a time, not the whole catalogue ----
  private readonly pageSize = 12;
  readonly visibleCount = signal(this.pageSize);
  readonly visible = computed<Product[]>(() => this.filtered().slice(0, this.visibleCount()));
  showMore(): void { this.visibleCount.update((n) => n + this.pageSize); }

  price = formatPrice;
  eff = effectivePrice;
  onSale = isOnSale;
  img = productImage;
  readonly cardSizes = CARD_SIZES;
  srcset(url: string): string { return imageSrcset(url, CARD_WIDTHS); }
  avgRounded(p: Product): number {
    return (p.ratingCount || 0) > 0 ? Math.round((p.ratingSum || 0) / (p.ratingCount || 1)) : 0;
  }

  private seo = inject(SeoService);

  constructor() {
    this.seo.page('Kauā Fragrances');
    this.narrowMq?.addEventListener('change', this.onNarrow);
    // Reset to the first page whenever the filter/search/sort changes.
    effect(() => {
      this.search(); this.category(); this.gender(); this.inStockOnly(); this.sort();
      this.visibleCount.set(this.pageSize);
    });
    this.route.queryParamMap.subscribe((q) => {
      const g = q.get('gender');
      this.gender.set(g ? g : 'all');
      if (g) setTimeout(() => this.scrollToShop(), 60);
    });
    this.timer = setInterval(() => {
      if (this.userPaused() || this.hoverPaused()) return;
      const n = this.banners().length;
      if (n > 1) this.slide.update((i) => (i + 1) % n);
    }, 5000);
  }

  ngOnDestroy(): void {
    clearInterval(this.timer);
    this.narrowMq?.removeEventListener('change', this.onNarrow);
  }

  prev(): void { const n = this.banners().length; this.slide.update((i) => (i - 1 + n) % n); }
  next(): void { const n = this.banners().length; this.slide.update((i) => (i + 1) % n); }

  goTo(i: number): void { this.slide.set(i); }

  togglePause(): void { this.userPaused.update((v) => !v); }

  // Only resume after focus leaves the whole carousel, not when moving between dots.
  onCarouselFocusOut(event: FocusEvent): void {
    const root = event.currentTarget as HTMLElement;
    if (!root.contains(event.relatedTarget as Node | null)) this.hoverPaused.set(false);
  }

  bannerImg(url?: string): string { return optimizedImage(url, 1600); }
  bannerSrcset(url?: string): string { return imageSrcset(url, [800, 1200, 1600, 2000]); }
  /** Phone banner art: Cloudinary widths when possible, else the plain URL. */
  mobileSrcset(url: string): string { return imageSrcset(url, [480, 768, 1080]) || optimizedImage(url, 1080); }

  bannerErr(ev: Event): void { (ev.target as HTMLImageElement).style.display = 'none'; }

  hasFilters(): boolean {
    return this.category() !== 'all' || this.gender() !== 'all' || this.inStockOnly();
  }
  clearFilters(): void {
    this.category.set('all');
    this.gender.set('all');
    this.inStockOnly.set(false);
  }
  reload(): void { location.reload(); }

  add(p: Product): void { this.cart.add(p); }

  incCard(p: Product): void {
    const max = p.stockQty == null ? 99 : p.stockQty;
    this.cart.setQty(p.id, Math.min(max, this.cart.qtyOf(p.id) + 1));
  }

  hasSizes(p: Product): boolean { return sizeOptions(p).length > 1; }
  anySale(p: Product): boolean { return sizeOptions(p).some((o) => sizeOnSale(o.size)); }
  anyAvailable(p: Product): boolean { return sizeOptions(p).some((o) => sizeAvailable(o.size)); }
  cardPrice(p: Product): number { return fromPrice(p); }
  cardWas(p: Product): number | null {
    const opts = sizeOptions(p);
    const sale = opts.find((o) => sizeOnSale(o.size));
    return sale ? sale.size.price : null;
  }

  cta(link?: string): void {
    const l = (link || '').trim();
    if (!l || l.startsWith('#')) { this.scrollToShop(); return; }
    if (/^https?:\/\//i.test(l)) { window.open(l, '_blank', 'noopener,noreferrer'); return; }
    this.router.navigateByUrl(l);
  }
  scrollToShop(): void { document.getElementById('shop')?.scrollIntoView({ behavior: 'smooth' }); }

  imgErr(ev: Event): void {
    const el = ev.target as HTMLImageElement;
    if (el.dataset['fallback']) { el.style.visibility = 'hidden'; return; }
    el.dataset['fallback'] = '1';
    el.removeAttribute('srcset');
    el.src = 'placeholder-men.jpg';
  }
}
