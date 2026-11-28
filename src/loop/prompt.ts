/**
 * Start-Prompt einer Worker-Session nach `backstube.md §2.8`. Fest englisch und unabhängig von der
 * Host-Locale, wie die Ausgaben von `backe mcp`; der Vertrag steckt im Skill.
 */
export function startPrompt(i: {
  issue: string;
  workflow: string;
  phase: string;
  skills: string[];
}): string {
  const skills = i.skills.length > 0 ? i.skills.map((s) => `\`${s}\``).join(', ') : 'none';
  return `Backstube worker. Issue \`${i.issue}\`, workflow \`${i.workflow}\`, phase \`${i.phase}\`. Skills for this phase: ${skills}. Load the skill \`backstube-worker\`.`;
}

/** Env jeder Session (`backstube.md §2.12`); `BACKE_LOOP_PORT_BASE` kommt mit Modul 3. */
export function spawnEnv(i: {
  slot: string;
  issue: string;
  phase: string;
}): Record<string, string> {
  return {
    BACKE_USER: i.slot,
    BACKE_LOOP: '1',
    BACKE_LOOP_ISSUE: i.issue,
    BACKE_LOOP_PHASE: i.phase,
    BACKE_LOOP_SLOT: i.slot,
  };
}
