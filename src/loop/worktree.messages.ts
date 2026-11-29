import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    pathOccupied: (path: string, branch: string) =>
      `${path} exists but is not the worktree of branch ${branch}`,
    stillRegistered: (path: string) => `${path} is still registered as a worktree after removal`,
  },
  de: {
    pathOccupied: (path: string, branch: string) =>
      `${path} existiert, ist aber nicht der Worktree des Branches ${branch}`,
    stillRegistered: (path: string) =>
      `${path} ist nach dem Entfernen weiterhin als Worktree registriert`,
  },
});
