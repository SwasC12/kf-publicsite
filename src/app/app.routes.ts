import { Routes } from '@angular/router';
import { ShopComponent } from '@features/shop/shop.component';

// The shop (landing page) is eager; every other page is a lazy chunk so the
// first load only downloads/parses what the home page needs. Chunks are
// preloaded a little after start-up (see IdlePreloading in app.config.ts), so
// later navigation is still instant.
export const routes: Routes = [
  { path: '', component: ShopComponent, title: 'Kauā Fragrances' },
  { path: 'product/:id', loadComponent: () => import('@features/product/product.component').then((m) => m.ProductComponent), title: 'Fragrance · Kauā Fragrances' },
  { path: 'saved', loadComponent: () => import('@features/saved/saved.component').then((m) => m.SavedComponent), title: 'Saved · Kauā Fragrances' },
  { path: 'cart', loadComponent: () => import('@features/cart/cart.component').then((m) => m.CartComponent), title: 'Cart · Kauā Fragrances' },
  { path: 'checkout', loadComponent: () => import('@features/checkout/checkout.component').then((m) => m.CheckoutComponent), title: 'Checkout · Kauā Fragrances' },
  { path: 'account', loadComponent: () => import('@features/account/account.component').then((m) => m.AccountComponent), title: 'My account · Kauā Fragrances' },
  { path: 'referrals', loadComponent: () => import('@features/pages').then((m) => m.ReferralsComponent), title: 'Refer a friend · Kauā Fragrances' },
  { path: 'track', loadComponent: () => import('@features/track/track.component').then((m) => m.TrackComponent), title: 'Track order · Kauā Fragrances' },
  { path: 'about', loadComponent: () => import('@features/pages').then((m) => m.AboutComponent), title: 'About · Kauā Fragrances' },
  { path: 'shipping', loadComponent: () => import('@features/pages').then((m) => m.ShippingComponent), title: 'Shipping & Returns · Kauā Fragrances' },
  { path: 'faq', loadComponent: () => import('@features/pages').then((m) => m.FaqComponent), title: 'FAQ · Kauā Fragrances' },
  { path: 'contact', loadComponent: () => import('@features/pages').then((m) => m.ContactComponent), title: 'Contact · Kauā Fragrances' },
  { path: 'terms', loadComponent: () => import('@features/pages').then((m) => m.TermsComponent), title: 'Terms of Sale · Kauā Fragrances' },
  { path: 'privacy', loadComponent: () => import('@features/pages').then((m) => m.PrivacyComponent), title: 'Privacy Policy · Kauā Fragrances' },
  { path: 'reset-password', loadComponent: () => import('@features/account/reset-password.component').then((m) => m.ResetPasswordComponent), title: 'Reset password · Kauā Fragrances' },
  { path: 'verify-email', loadComponent: () => import('@features/account/verify-email.component').then((m) => m.VerifyEmailComponent), title: 'Verify email · Kauā Fragrances' },
  { path: 'order-confirmed', loadComponent: () => import('@features/checkout/confirmation.component').then((m) => m.ConfirmationComponent), title: 'Order placed · Kauā Fragrances' },
  { path: '**', redirectTo: '' },
];
