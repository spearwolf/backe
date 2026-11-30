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
