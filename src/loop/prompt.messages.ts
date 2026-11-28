import { catalog } from '../i18n/catalog.ts';

/** Start-Prompt der Worker-Session (`backstube.md §2.8`); Modul 3 entscheidet, welche Sprache gilt. */
export const m = catalog({
  en: {
    start: (issue: string, workflow: string, phase: string, skills: string) =>
      `Backstube worker. Issue \`${issue}\`, workflow \`${workflow}\`, phase \`${phase}\`. Skills of this phase: \`${skills}\`. Load the skill \`backstube-worker\`.`,
  },
  de: {
    start: (issue: string, workflow: string, phase: string, skills: string) =>
      `Worker der Backstube. Issue \`${issue}\`, Workflow \`${workflow}\`, Phase \`${phase}\`. Skills dieser Phase: \`${skills}\`. Lade den Skill \`backstube-worker\`.`,
  },
});
