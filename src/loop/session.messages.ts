import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    noPortRange: (identity: string) =>
      `'${identity}' is neither a slot nor the reviewer and has no port range`,
    noMergeWorktree: (repo: string) =>
      `project repo '${repo}' has no merge worktree and no port range`,
    mcpJsonSyntax: (file: string, detail: string) => `${file}: invalid JSON: ${detail}`,
    mcpJsonVar: (file: string, server: string, name: string) =>
      `${file}: server '${server}' uses \${${name}}, which is not set and has no default`,
  },
  de: {
    noPortRange: (identity: string) =>
      `»${identity}« ist weder ein Slot noch der Reviewer und hat keinen Port-Bereich`,
    noMergeWorktree: (repo: string) =>
      `Project-Repo »${repo}« hat keinen Merge-Worktree und keinen Port-Bereich`,
    mcpJsonSyntax: (file: string, detail: string) => `${file}: ungültiges JSON: ${detail}`,
    mcpJsonVar: (file: string, server: string, name: string) =>
      `${file}: Server »${server}« nutzt \${${name}}, das nicht gesetzt ist und keinen Default hat`,
  },
});
