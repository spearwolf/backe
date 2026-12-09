/**
 * Eingang einer Rückfrage (`rueckfragen.md §2.3`): Die Fragen werden Entscheidungen, signiert vom
 * Slot der Session, das Arbeits-Issue wartet auf `blocked`; der Run merkt sich den Beginn des
 * Live-Fensters (§2.4), das Journal die angelegten Fragen.
 */
import { BackeError } from '../core/errors.ts';
import { executeWrite } from '../services/write.ts';
import { questionOps, questionRef } from './ask.ts';
import { issueIn } from './backlog-writes.ts';
import { kvSet, updateRun } from './db/tables.ts';
import type { EngineDeps } from './execute.ts';
import { journalEvent, journalFailed } from './journal.ts';
import type { AskForm, SpawnSpec } from './runtime/types.ts';
import { ASK_CALL_PREFIX } from './snapshot.ts';
import { backstubeView } from './workflows.ts';

const ASKING_STATES: readonly string[] = ['in_progress', 'review'];

/**
 * Schreibt die Fragen als ein Batch des Slots, nur solange das Arbeits-Issue noch in der Phase
 * dieses Runs läuft; sonst `conflict` und nichts geschrieben. Die Fragen gehen an die Triage, ohne
 * Triage an den Menschen.
 */
export async function intakeQuestions(
  deps: EngineDeps,
  spec: SpawnSpec,
  form: AskForm,
): Promise<{ questions: string[] }> {
  const { refs } = await executeWrite(await deps.as(spec.slot), {
    kind: 'derive',
    derive: (s) => {
      // Unter dem Write-Lock gegen den frischen Stand: Hat der Mensch das Issue inzwischen
      // gehalten oder läuft schon ein anderer Run, ist die Frage überholt.
      const work = issueIn(s, spec.issue);
      const view = backstubeView(work);
      if (
        !ASKING_STATES.includes(work.state) ||
        view.status !== 'running' ||
        view.session !== spec.run
      ) {
        throw new BackeError(
          'conflict',
          `issue ${spec.issue} is no longer running in run ${spec.run} (state ${work.state}, status ${view.status ?? 'none'})`,
        );
      }
      return questionOps({
        work,
        run: spec.run,
        phase: spec.phase,
        form,
        assignee: deps.cfg.triage ?? deps.cfg.human,
      });
    },
  });
  const questions = form.questions.map((_, n) => {
    const id = refs[questionRef(n)];
    if (id === undefined) {
      throw new BackeError('unexpected', `the batch returned no id for ${questionRef(n)}`);
    }
    return id;
  });
  // Ab hier steht die Frage im Backlog, und der ist die Wahrheit: Der Eingang gelingt, sonst lehnte
  // die Runtime eine Frage ab, auf die das Issue schon wartet. `asking_since` zuerst, an ihm hängen
  // die Regeln des Live-Fensters; mit ihm in einer Transaktion der offene Aufruf.
  const call = form.questions
    .map((q, n) => ({ n: Number(q.field.slice('question_'.length)), id: questions[n] }))
    .sort((a, b) => a.n - b.n)
    .map((q) => q.id);
  const entry = {
    tick: deps.tick,
    action: 'elicitation',
    rule: 'runtime',
    run_id: spec.run,
    issue_id: spec.issue,
  } as const;
  try {
    deps.db.exec('BEGIN IMMEDIATE');
    try {
      updateRun(deps.db, spec.run, { asking_since: deps.now().toISOString() });
      kvSet(deps.db, `${ASK_CALL_PREFIX}${spec.run}`, JSON.stringify(call));
      deps.db.exec('COMMIT');
    } catch (error) {
      deps.db.exec('ROLLBACK');
      throw error;
    }
  } catch (error) {
    bestEffort(() => journalFailed(deps.db, entry, error, deps.now));
    return { questions };
  }
  const payload = { tool_call_id: form.toolCallId, questions };
  bestEffort(() => journalEvent(deps.db, { ...entry, payload }, 'succeeded', deps.now));
  return { questions };
}

/** Ein Journal-Eintrag ist Erklärung, keine Wahrheit (`backstube.md §2.9.2`): sein Fehler fällt weg. */
function bestEffort(write: () => void): void {
  try {
    write();
  } catch {
    // wie ein verworfenes Ereignis der Runtime
  }
}
