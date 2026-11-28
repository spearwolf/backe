import type { HoldReason } from './workflows.ts';

/** Feste englische Texte für das Backlog; bewusst nicht im i18n-Katalog (locale-unabhängig). */
const QUOTE = '"';
const q = (v: string | undefined): string => `${QUOTE}${v ?? ''}${QUOTE}`;

export function holdText(r: HoldReason): string {
  const d = r.detail;
  switch (r.code) {
    case 'unknown_workflow':
      return `Unknown workflow ${q(d.workflow)}; known: ${d.known ?? ''}`;
    case 'unknown_phase':
      return `Unknown phase ${q(d.phase)} in workflow ${q(d.workflow)}`;
    case 'unknown_harness':
      return `Unknown harness ${q(d.harness)}; it is not defined in harnesses`;
    case 'unsupported_mode':
      return `Unsupported working mode ${q(d.mode)}; only ${q('scratch')} is available`;
  }
}
