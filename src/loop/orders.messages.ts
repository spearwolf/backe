import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    twoTargets: (a: string, b: string) => `Give one target, not both ${a} and ${b}`,
    twoTargetsHint: 'Pass either a sprint, an issue or a project',
    noTarget: 'No target given and no sprint in the context',
    noTargetHint: 'Pass `<sprint>` or `--sprint <sprint>`, or set a sprint context',
    ambiguous: (ref: string) => `${ref} is both a sprint and an issue`,
    ambiguousHint: 'Pick one with `--sprint` or `--issue`',
    notFound: (ref: string) => `${ref} is neither a sprint nor an issue`,
    sprintNotFound: (ref: string) => `Sprint ${ref} does not exist`,
    projectNotFound: (ref: string) => `Project ${ref} does not exist`,
    targetSprint: 'The target `sprint` is not available yet',
    targetSprintHint: 'Only `--target default` works for now',
    noActiveOrder: (kind: string, ref: string) => `No active order for ${kind} ${ref}`,
    noActiveOrderHint: 'See the orders with `backe loop status`',
  },
  de: {
    twoTargets: (a: string, b: string) => `Ein Ziel angeben, nicht ${a} und ${b} zugleich`,
    twoTargetsHint: 'Entweder einen Sprint, ein Issue oder ein Projekt nennen',
    noTarget: 'Kein Ziel angegeben und kein Sprint im Kontext',
    noTargetHint: '`<sprint>` oder `--sprint <sprint>` angeben oder einen Sprint-Kontext setzen',
    ambiguous: (ref: string) => `${ref} ist zugleich ein Sprint und ein Issue`,
    ambiguousHint: 'Mit `--sprint` oder `--issue` festlegen',
    notFound: (ref: string) => `${ref} ist weder ein Sprint noch ein Issue`,
    sprintNotFound: (ref: string) => `Der Sprint ${ref} existiert nicht`,
    projectNotFound: (ref: string) => `Das Projekt ${ref} existiert nicht`,
    targetSprint: 'Das Ziel `sprint` gibt es noch nicht',
    targetSprintHint: 'Vorerst geht nur `--target default`',
    noActiveOrder: (kind: string, ref: string) => `Kein aktiver Auftrag für ${kind} ${ref}`,
    noActiveOrderHint: 'Die Aufträge zeigt `backe loop status`',
  },
});
