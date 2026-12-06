import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    unrecognizedUrl: (input: string) => `Project repo URL not recognized: '${input}'`,
    hint: 'Allowed: https://…, http://…, ssh://[user@]host[:port]/path, [user@]host:path, gh:owner/name, absolute path (/…) or file:///…',
  },
  de: {
    unrecognizedUrl: (input: string) => `Project-Repo-URL nicht erkannt: »${input}«`,
    hint: 'Erlaubt: https://…, http://…, ssh://[user@]host[:port]/pfad, [user@]host:pfad, gh:owner/name, absoluter Pfad (/…) oder file:///…',
  },
});
