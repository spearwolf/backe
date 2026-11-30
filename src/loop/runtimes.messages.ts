import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    unknownHarness: (name: string) => `Harness »${name}« is not defined in the loop config`,
    issueUnreadable: (id: string) =>
      `Issue ${id} is missing from the working copy of the session's identity`,
  },
  de: {
    unknownHarness: (name: string) => `Harness »${name}« ist in der Loop-Config nicht definiert`,
    issueUnreadable: (id: string) =>
      `Issue ${id} fehlt in der Arbeitskopie der Identität der Session`,
  },
});
