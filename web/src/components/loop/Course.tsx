/**
 * Verlauf eines Issues in der Schnellansicht (ui.md §2.18, backstube.md §2.14): der Stand im
 * Klartext und je Durchgang die Schritte mit Zeichen, Phase, Worker, Zeitspanne, Dauer und Ausgang;
 * hat ein Schritt mehrere Läufe, stehen sie eingerückt darunter, jeder mit dem Grund seines Endes;
 * ein gescheiterter Merge-Versuch nennt die Runde, die er auslöste.
 * Gerechnet wird auf dem Stand, den der Tab zeigt, nicht auf dem Live-Zustand.
 */

import { askRun } from '@backe/core/decision.ts';
import {
  type CoursePass,
  type CourseRun,
  type CourseStep,
  currentStep,
} from '@backe/loop/course.ts';
import type { BacklogSnapshot } from '@backe/store/snapshot.ts';
import type { LoopJson } from '@backe/ui/api.ts';
import { useId, useMemo } from 'react';
import { ageSince, formatAge } from '../../app/loop-format.ts';
import { courseStarted } from '../../app/loop-model.ts';
import { formatTime } from '../../lib/format.ts';
import { m } from '../../views/loop.messages.ts';
import { IssueLink } from './IssueLink.tsx';
import { OutcomeMark, STATUSES, STEP_OUTCOMES } from './loop-badges.tsx';

/** Ausgänge, die schon das Zeichen sagt; die übrigen stehen zusätzlich als Text da. */
const MARK_ONLY = ['done', 'running', 'todo', 'merged'];

/** `10:27:00–10:32:00`, ohne Ende `seit 10:27:00`. */
export function Span({ from, to }: { from: string; to: string | undefined }) {
  if (to === undefined) return <time dateTime={from}>{m.courseSince(formatTime(from))}</time>;
  return (
    <>
      <time dateTime={from}>{formatTime(from)}</time>–<time dateTime={to}>{formatTime(to)}</time>
    </>
  );
}

type Shared = {
  questions: ReadonlyMap<string, string[]>;
  /** Runde je Merge-Job, dessen gescheiterter Versuch sie auslöste. */
  rounds: ReadonlyMap<number, number>;
  backlog: string;
  now: number;
};

/** Der Verweis eines gescheiterten Versuchs auf seine Runde unter »Runden«; sonst nichts. */
function RoundRef(props: {
  job: CourseStep['merges'][number] | undefined;
  rounds: ReadonlyMap<number, number>;
}) {
  const { job, rounds } = props;
  const round = job === undefined ? undefined : rounds.get(job.id);
  return round === undefined ? null : <span>{m.courseRound(round)}</span>;
}

function RunItem(props: { run: CourseRun; resumed: boolean } & Shared) {
  const { run, resumed, questions, backlog } = props;
  const text =
    run.end === 'asked'
      ? m.runAsked
      : run.end === 'parked'
        ? m.runParked
        : run.end === 'done' && resumed
          ? m.runResumed
          : STATUSES[run.end].label();
  return (
    <li className="flex flex-wrap gap-x-3 text-muted-foreground">
      <span className="whitespace-nowrap">
        <Span from={run.started_at} to={run.ended_at} />
      </span>
      <span>{text}</span>
      {(questions.get(run.id) ?? []).map((id) => (
        <IssueLink key={id} backlog={backlog} id={id} />
      ))}
    </li>
  );
}

function StepItem({ step, ...shared }: { step: CourseStep } & Shared) {
  const { label } = STEP_OUTCOMES[step.outcome];
  const worker = [...new Set(step.runs.map((r) => r.slot))].join(', ');
  const harness = [...new Set(step.runs.flatMap((r) => r.harness ?? []))].join(', ');
  const merge = step.merges.at(-1);
  const sha = step.merges.find((j) => j.new_sha !== undefined)?.new_sha;
  const { started_at: from, ended_at: to } = step;
  const age =
    from === undefined
      ? undefined
      : to === undefined
        ? ageSince(from, shared.now)
        : formatAge(Date.parse(to) - Date.parse(from));
  return (
    <li data-step={step.phase} className="space-y-0.5">
      <div className="flex flex-wrap items-baseline gap-x-3">
        <span role="img" aria-label={label()} className="w-4 text-center">
          <OutcomeMark outcome={step.outcome} />
        </span>
        <span className="min-w-16">{step.phase}</span>
        {worker !== '' && (
          <span className="font-mono text-xs" title={harness === '' ? undefined : harness}>
            {worker}
          </span>
        )}
        {from !== undefined && (
          <span className="whitespace-nowrap text-muted-foreground">
            <Span from={from} to={to} />
          </span>
        )}
        {age !== undefined && <span className="text-muted-foreground">{age}</span>}
        {step.runs.length > 1 && (
          <span className="text-muted-foreground">{m.courseRuns(step.runs.length)}</span>
        )}
        {merge !== undefined && (
          <span className="text-muted-foreground">
            {m.mergeAttempts(merge.target, step.merges.length)}
          </span>
        )}
        {sha !== undefined && <span className="font-mono text-xs">{sha.slice(0, 12)}</span>}
        {!MARK_ONLY.includes(step.outcome) && <span>{label()}</span>}
        {step.merges.length === 1 && <RoundRef job={merge} rounds={shared.rounds} />}
      </div>
      {step.merges.length > 1 && (
        <ol className="ml-8 space-y-0.5 text-xs text-muted-foreground">
          {step.merges.map((job) => (
            <li key={job.id} className="flex flex-wrap gap-x-3">
              <span>{STEP_OUTCOMES[job.status === 'pending' ? 'queued' : job.status].label()}</span>
              <span className="whitespace-nowrap">
                <Span
                  from={job.created_at}
                  to={
                    job.status === 'pending' || job.status === 'running'
                      ? undefined
                      : job.updated_at
                  }
                />
              </span>
              <RoundRef job={job} rounds={shared.rounds} />
            </li>
          ))}
        </ol>
      )}
      {step.runs.length > 1 && (
        <ol className="ml-8 space-y-0.5 text-xs">
          {step.runs.map((run, i) => (
            <RunItem
              key={run.id}
              run={run}
              resumed={['asked', 'parked'].includes(step.runs[i - 1]?.end ?? '')}
              {...shared}
            />
          ))}
        </ol>
      )}
    </li>
  );
}

function PassItem({ pass, ...shared }: { pass: CoursePass } & Shared) {
  return (
    <>
      <h4 className="mt-1 text-xs font-semibold">{m.coursePass(pass.n)}</h4>
      <ol className="space-y-1 text-sm">
        {pass.steps.map((step) => (
          // Ein Schritt der Phase kann im Durchgang nur einmal stehen; ausstehende haben keinen Lauf.
          <StepItem
            key={`${step.phase}:${step.runs[0]?.id ?? step.merges[0]?.id ?? ''}`}
            step={step}
            {...shared}
          />
        ))}
      </ol>
    </>
  );
}

/** Der Stand im Klartext: Phase, Durchgang und Worker mit Beginn bzw., nach dem Ende, Ende des Schritts. */
export function CourseHead({ course, phase }: { course: readonly CoursePass[]; phase?: string }) {
  const at = currentStep(course, phase);
  if (at === undefined) return null;
  const { started_at: from, ended_at: to } = at.step;
  const time =
    from === undefined
      ? undefined
      : to === undefined
        ? m.courseSince(formatTime(from))
        : m.courseEnded(formatTime(to));
  const worker = at.step.runs.at(-1)?.slot;
  const since =
    time === undefined ? undefined : [worker, time].filter((x) => x !== undefined).join(' ');
  return <p className="text-sm font-medium">{m.courseHead(at.step.phase, at.pass, since)}</p>;
}

export function Course(props: {
  backlog: string;
  course: readonly CoursePass[];
  /** Die Runden des Issues (backstube.md §2.14). */
  rounds: LoopJson['rounds'];
  snapshot: BacklogSnapshot | undefined;
  now: number;
}) {
  const { backlog, course, snapshot, now } = props;
  const rounds = useMemo(
    () =>
      new Map(
        props.rounds.flatMap((r) => (r.merge_job === undefined ? [] : [[r.merge_job, r.round]])),
      ),
    [props.rounds],
  );
  const headingId = useId();
  // Die Rückfragen eines Laufs sind die Issues mit `backstube.ask.run` auf ihn, offen oder erledigt;
  // ein Fragebogen hat mehrere an einem Lauf.
  const questions = useMemo(() => {
    const out = new Map<string, string[]>();
    for (const { data } of snapshot?.issues.values() ?? []) {
      const run = askRun(data);
      if (typeof run === 'string') out.set(run, [...(out.get(run) ?? []), data.id]);
    }
    return out;
  }, [snapshot]);
  return (
    <section aria-labelledby={headingId} className="space-y-1">
      <h3 id={headingId} className="text-xs font-semibold text-muted-foreground">
        {m.course}
      </h3>
      {courseStarted(course) ? (
        course.map((pass) => (
          <PassItem
            key={pass.n}
            pass={pass}
            questions={questions}
            rounds={rounds}
            backlog={backlog}
            now={now}
          />
        ))
      ) : (
        <p className="text-sm text-muted-foreground">{m.noCourse}</p>
      )}
    </section>
  );
}
