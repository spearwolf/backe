import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    syntax: (file: string, line: number, code: string) => `${file}:${line}: ${code}`,
  },
  de: {
    syntax: (file: string, line: number, code: string) => `${file}:${line}: ${code}`,
  },
});
