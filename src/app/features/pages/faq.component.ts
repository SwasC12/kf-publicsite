import { Component, inject } from '@angular/core';
import { RouterLink } from '@angular/router';
import { SeoService } from '@core/services/seo.service';
import { SettingsService } from '@core/services/settings.service';
import { IconComponent } from '@shared/components/icon/icon.component';

@Component({
  selector: 'app-faq',
  standalone: true,
  imports: [RouterLink, IconComponent],
  templateUrl: './faq.component.html',
  styleUrl: './faq.component.scss',
})
export class FaqComponent {
  readonly settings = inject(SettingsService);
  constructor() { inject(SeoService).page('FAQ'); }
}
