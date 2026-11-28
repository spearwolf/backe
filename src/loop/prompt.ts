import { m } from './prompt.messages.ts';

/** Start-Prompt einer Worker-Session nach `backstube.md §2.8`; der Vertrag steckt im Skill. */
export function startPrompt(i: {
  issue: string;
  workflow: string;
  phase: string;
  skills: string[];
}): string {
  const skills = i.skills.length > 0 ? i.skills.join(', ') : '-';
  return m.start(i.issue, i.workflow, i.phase, skills);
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
