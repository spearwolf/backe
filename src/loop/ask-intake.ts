/**
 * Eingang einer Rückfrage (`rueckfragen.md §2.3`): Die Fragen werden Entscheidungen, signiert vom
 * Slot der Session, das Arbeits-Issue wartet auf `blocked`; der Run merkt sich den Beginn des
 * Live-Fensters (§2.4), das Journal die angelegten Fragen.
 */
import { BackeError } from '../core/errors.ts';
import { executeWrite } from '../services/write.ts';
import { questionOps } from './ask.ts';
import { issueIn } from './backlog-writes.ts';
import { updateRun } from './db/tables.ts';
import type { EngineDeps } from './execute.ts';
import { journalEvent } from './journal.ts';
import type { AskForm, SpawnSpec } from './runtime/types.ts';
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
  const questions = form.questions.map((_, n) => refs[`$q${n}`] as string);
  updateRun(deps.db, spec.run, { asking_since: deps.now().toISOString() });
  journalEvent(
    deps.db,
    {
      tick: deps.tick,
      action: 'elicitation',
      rule: 'runtime',
      run_id: spec.run,
      issue_id: spec.issue,
      payload: { tool_call_id: form.toolCallId, questions },
    },
    'succeeded',
    deps.now,
  );
  return { questions };
}
