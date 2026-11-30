import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    relativeDir: (dir: string) =>
      `skills_dir ${dir} is relative; it must be absolute or start with ~/`,
    relativeDirHint: 'Write the user skill directory of the harness as ~/… or as an absolute path',
  },
  de: {
    relativeDir: (dir: string) =>
      `skills_dir ${dir} ist relativ; er muss absolut sein oder mit ~/ beginnen`,
    relativeDirHint:
      'Das User-Skill-Verzeichnis des Harness als ~/… oder als absoluten Pfad schreiben',
  },
});
