import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    unknownHarness: (name: string) => `Harness »${name}« is not defined in the loop config`,
    issueUnreadable: (id: string) => `Issue ${id} is missing from the working copy`,
    noQuestions: 'The loop does not take questions from sessions yet',
  },
  de: {
    unknownHarness: (name: string) => `Harness »${name}« ist in der Loop-Config nicht definiert`,
    issueUnreadable: (id: string) => `Issue ${id} fehlt in der Arbeitskopie`,
    noQuestions: 'Die Backstube nimmt noch keine Rückfragen von Sessions an',
  },
});
