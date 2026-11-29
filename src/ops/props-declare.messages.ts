import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    declaredDifferently: (key: string) =>
      `Property '${key}' is already declared differently in backlog.jsonc`,
    declaredDifferentlyHint:
      'Tightening or removing a declaration is a hand edit of .backe/backlog.jsonc.',
    adminsOnly: (actor: string) => `Only admins declare properties; ${actor} is not an admin`,
  },
  de: {
    declaredDifferently: (key: string) =>
      `Property »${key}« ist in backlog.jsonc schon anders deklariert`,
    declaredDifferentlyHint:
      'Eine Deklaration verschärfen oder entfernen geht per Hand-Edit von .backe/backlog.jsonc.',
    adminsOnly: (actor: string) => `Properties deklarieren nur Admins; ${actor} ist kein Admin`,
  },
});
