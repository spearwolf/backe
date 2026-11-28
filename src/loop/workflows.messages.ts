import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    worktreeWithoutMerge: (name: string) =>
      `Workflow '${name}' uses cwd 'worktree' but has no 'merge' phase`,
    duplicatePhase: (name: string, phase: string) =>
      `Workflow '${name}' has the phase '${phase}' more than once`,
    reservedPhase: (name: string, phase: string) =>
      `Workflow '${name}' uses the reserved phase name '${phase}'`,
  },
  de: {
    worktreeWithoutMerge: (name: string) =>
      `Workflow »${name}« nutzt cwd »worktree«, hat aber keine Phase »merge«`,
    duplicatePhase: (name: string, phase: string) =>
      `Workflow »${name}« enthält die Phase »${phase}« mehrfach`,
    reservedPhase: (name: string, phase: string) =>
      `Workflow »${name}« verwendet den reservierten Phasennamen »${phase}«`,
  },
});
