import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    worktreeWithoutMerge: (name: string) =>
      `Workflow '${name}' uses cwd 'worktree' but has no 'merge' phase`,
    duplicatePhase: (name: string, phase: string) =>
      `Workflow '${name}' has the phase '${phase}' more than once`,
    reservedPhase: (name: string, phase: string) =>
      `Workflow '${name}' uses the reserved phase name '${phase}'`,
    choiceDefaultUnknown: (name: string, choice: string, value: string) =>
      `Workflow '${name}': the default '${value}' of choice '${choice}' is not among its values`,
    skillsFromUnknown: (name: string, phase: string, choice: string) =>
      `Workflow '${name}': phase '${phase}' takes skills from the undeclared choice '${choice}'`,
  },
  de: {
    worktreeWithoutMerge: (name: string) =>
      `Workflow »${name}« nutzt cwd »worktree«, hat aber keine Phase »merge«`,
    duplicatePhase: (name: string, phase: string) =>
      `Workflow »${name}« enthält die Phase »${phase}« mehrfach`,
    reservedPhase: (name: string, phase: string) =>
      `Workflow »${name}« verwendet den reservierten Phasennamen »${phase}«`,
    choiceDefaultUnknown: (name: string, choice: string, value: string) =>
      `Workflow »${name}«: der Default »${value}« der Prozessfrage »${choice}« steht nicht unter ihren Werten`,
    skillsFromUnknown: (name: string, phase: string, choice: string) =>
      `Workflow »${name}«: Phase »${phase}« nimmt Skills aus der nicht deklarierten Prozessfrage »${choice}«`,
  },
});
