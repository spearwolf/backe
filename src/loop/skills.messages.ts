import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    relativeDir: (dir: string) =>
      `skills_dir ${dir} is relative; it must be absolute or start with ~/`,
    relativeDirHint: 'Write the user skill directory of the harness as ~/… or as an absolute path',
    skillsReplace: (outdated: string, missing: string, dir: string) =>
      `Replace ${outdated} in ${dir}? It differs from the packaged version, a hand edit there is lost${missing === '' ? '' : `; also install ${missing}`}`,
  },
  de: {
    relativeDir: (dir: string) =>
      `skills_dir ${dir} ist relativ; er muss absolut sein oder mit ~/ beginnen`,
    relativeDirHint:
      'Das User-Skill-Verzeichnis des Harness als ~/… oder als absoluten Pfad schreiben',
    skillsReplace: (outdated: string, missing: string, dir: string) =>
      `${outdated} in ${dir} ersetzen? Die Fassung weicht vom Paket ab, ein Hand-Edit dort geht verloren${missing === '' ? '' : `; dazu ${missing} installieren`}`,
  },
});
