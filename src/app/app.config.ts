import { ApplicationConfig, Injectable, provideZoneChangeDetection } from '@angular/core';
import { PreloadingStrategy, Route, provideRouter, withInMemoryScrolling, withPreloading } from '@angular/router';
import { Observable, mergeMap, timer } from 'rxjs';

import { routes } from './app.routes';

/**
 * Preload the lazy page chunks a few seconds after start-up, once the home
 * page has rendered and its images/data are in, so they never compete with the
 * first paint but taps on a product/cart are still instant.
 */
@Injectable({ providedIn: 'root' })
export class IdlePreloading implements PreloadingStrategy {
  preload(_route: Route, load: () => Observable<unknown>): Observable<unknown> {
    return timer(3000).pipe(mergeMap(() => load()));
  }
}

export const appConfig: ApplicationConfig = {
  providers: [
    provideZoneChangeDetection({ eventCoalescing: true }),
    provideRouter(
      routes,
      withInMemoryScrolling({ scrollPositionRestoration: 'top' }),
      withPreloading(IdlePreloading),
    ),
  ],
};
