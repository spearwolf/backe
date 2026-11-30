import { catalog } from '../../i18n/catalog.ts';

export const m = catalog({
  en: {
    mergeFailed: (branch: string, ref: string, reason: string) =>
      `Merging ${ref} into ${branch} failed: ${reason}`,
  },
  de: {
    mergeFailed: (branch: string, ref: string, reason: string) =>
      `${ref} ließ sich nicht in ${branch} mergen: ${reason}`,
  },
});
