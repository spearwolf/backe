import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    unknownHarness: (name: string) => `Harness »${name}« is not defined in the loop config`,
  },
  de: {
    unknownHarness: (name: string) => `Harness »${name}« ist in der Loop-Config nicht definiert`,
  },
});
