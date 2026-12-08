import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    refIssue: 'issue',
    refProject: 'project',
    refSprint: 'sprint',
    refRepo: 'project repo',
    refUser: 'user',
    hierarchyCycle: (a: string, b: string) => `Cycle via parent and depends_on: ${a} -> ${b}`,
    parentDone: (id: string, parent: string) => `${id}: parent ${parent} is done`,
    decisionParent: (id: string, parent: string) =>
      `${id}: parent ${parent} is a decision, decisions have no sub-issues`,
    missingRefs: (id: string, list: string) => `${id}: reference to something nonexistent: ${list}`,
    fieldCycle: (field: string, cycle: string) => `Cycle in ${field}: ${cycle}`,
    repoRepeated: (id: string, name: string) =>
      `${id}: project repo '${name}' appears more than once in "repos"`,
    repoRepeatedHint: 'Only one entry per project repo is allowed ("name" or "name@ref").',
  },
  de: {
    refIssue: 'Issue',
    refProject: 'Projekt',
    refSprint: 'Sprint',
    refRepo: 'Project-Repo',
    refUser: 'User',
    hierarchyCycle: (a: string, b: string) => `Zyklus über parent und depends_on: ${a} -> ${b}`,
    parentDone: (id: string, parent: string) => `${id}: Parent ${parent} ist done`,
    decisionParent: (id: string, parent: string) =>
      `${id}: Parent ${parent} ist eine Entscheidung, Entscheidungen haben keine Sub-Issues`,
    missingRefs: (id: string, list: string) => `${id}: Referenz auf Nichtexistierendes: ${list}`,
    fieldCycle: (field: string, cycle: string) => `Zyklus in ${field}: ${cycle}`,
    repoRepeated: (id: string, name: string) =>
      `${id}: Project-Repo »${name}« steht mehrfach in "repos"`,
    repoRepeatedHint: 'Je Project-Repo ist nur ein Eintrag erlaubt ("name" oder "name@ref").',
  },
});
