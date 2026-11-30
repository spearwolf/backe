/**
 * Commit-Message eines Revert-Jobs (backstube.md §2.6.5, »Rückgängig«): die Form von `git revert`
 * mit geraden Anführungszeichen, dazu der Trailer `Backe-Revert`; locale-unabhängig. Eigene Datei,
 * damit `test/conventions.test.ts` nur sie von der Regel »…« statt "…" ausnimmt.
 */
export function revertMessage(m: { title: string; sha: string; issue: string }): string {
  return `Revert "${m.title}"\n\nThis reverts commit ${m.sha}.\n\nBacke-Revert: ${m.issue}\n`;
}
