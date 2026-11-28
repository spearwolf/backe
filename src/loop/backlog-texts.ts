import type { HoldReason } from './workflows.ts';

/** Feste englische Texte für das Backlog; bewusst nicht im i18n-Katalog (locale-unabhängig). */
export function holdText(r: HoldReason): string {
  const d = r.detail;
  switch (r.code) {
    case 'unknown_workflow':
      return `Unknown workflow '${d.workflow}'; known: ${d.known}`;
    case 'unknown_phase':
      return `Unknown phase '${d.phase}' in workflow '${d.workflow}'`;
    case 'unknown_harness':
      return `Unknown harness '${d.harness}'; it is not defined in harnesses`;
    case 'unsupported_mode':
      return `Unsupported working mode '${d.mode}'; only 'scratch' is available`;
  }
}
