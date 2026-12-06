import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    dropped: (urls: readonly string[]) =>
      `Local paths without a matching Project-Repo were dropped from the user config: ${urls.join(', ')}`,
    unresolvable: (urls: readonly string[]) =>
      `Local paths that cannot be resolved were dropped from the user config: ${urls.join(', ')}`,
  },
  de: {
    dropped: (urls: readonly string[]) =>
      `Lokale Pfade ohne passendes Project-Repo sind aus der User-Config entfallen: ${urls.join(', ')}`,
    unresolvable: (urls: readonly string[]) =>
      `Lokale Pfade, die sich nicht auflösen lassen, sind aus der User-Config entfallen: ${urls.join(', ')}`,
  },
});
