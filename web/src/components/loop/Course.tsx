/**
 * Verlauf eines Issues in der Schnellansicht (ui.md §2.18, backstube.md §2.14): der Stand im
 * Klartext und je Durchgang die Schritte mit Zeichen, Phase, Worker, Zeitspanne, Dauer und Ausgang;
 * hat ein Schritt mehrere Läufe, stehen sie eingerückt darunter, jeder mit dem Grund seines Endes.
 * Gerechnet wird auf dem Stand, den der Tab zeigt, nicht auf dem Live-Zustand.
 */
import {
  type CoursePass,
  type CourseRun,
  type CourseStep,
  currentStep,
} from '@backe/loop/course.ts';
import { backstubeView } from '@backe/loop/issue-view.ts';
import type { LoopJson } from '@backe/ui/api.ts';
import { useId, useMemo } from 'react';
import { ageSince, formatAge } from '../../app/loop-format.ts';
import { loopCourse } from '../../app/loop-model.ts';
import { useStore } from '../../data/store-context.tsx';
import { useSignal } from '../../data/use-signal.ts';
import { formatTime } from '../../lib/format.ts';
import { type Clock, useNow } from '../../lib/use-now.ts';
import { m } from '../../views/loop.messages.ts';
import { IssueLink } from './IssueLink.tsx';
import { OutcomeMark, STATUSES, STEP_OUTCOMES } from './loop-badges.tsx';

/** Ausgänge, die schon das Zeichen sagt; die übrigen stehen zusätzlich als Text da. */
const MARK_ONLY = ['done', 'running', 'todo', 'merged'];

/** `10:27:00–10:32:00`, ohne Ende `seit 10:27:00`. */
function Span({ from, to }: { from: string; to: string | undefined }) {
  if (to === undefined) return <time dateTime={from}>{m.courseSince(formatTime(from))}</time>;
  return (
    <>
      <time dateTime={from}>{formatTime(from)}</time>–<time dateTime={to}>{formatTime(to)}</time>
    </>
  );
}

type Shared = { questions: ReadonlyMap<string, string>; backlog: string; now: number };

function RunItem(props: { run: CourseRun; resumed: boolean } & Shared) {
  const { run, resumed, questions, backlog } = props;
  const question = questions.get(run.id);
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
      {question !== undefined && <IssueLink backlog={backlog} id={question} />}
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
      </div>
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

export function Course(props: { backlog: string; state: LoopJson; issue: string; clock: Clock }) {
  const { backlog, state, issue } = props;
  const headingId = useId();
  const now = useNow(props.clock);
  const snapshot = useSignal(useStore().toSnapshot);
  const data = snapshot?.issues.get(issue)?.data;
  const { course } = useMemo(() => loopCourse(state, issue, data), [state, issue, data]);
  // Die Rückfrage eines Laufs ist das Issue mit `backstube.ask.run` auf ihn, offen oder erledigt.
  const questions = useMemo(() => {
    const out = new Map<string, string>();
    for (const { data: d } of snapshot?.issues.values() ?? []) {
      const ask = d.props?.['backstube.ask'];
      const run =
        typeof ask === 'object' && ask !== null && !Array.isArray(ask) ? ask.run : undefined;
      if (typeof run === 'string') out.set(run, d.id);
    }
    return out;
  }, [snapshot]);
  const at = currentStep(course, data === undefined ? undefined : backstubeView(data).phase);
  const since = at?.step.started_at;
  const worker = at?.step.runs.at(-1)?.slot;
  const stand =
    at === undefined
      ? undefined
      : m.courseHead(
          at.step.phase,
          at.pass,
          since === undefined
            ? undefined
            : [worker, m.courseSince(formatTime(since))].filter((x) => x !== undefined).join(' '),
        );
  const started = course.some((p) => p.steps.some((s) => s.outcome !== 'todo'));
  return (
    <>
      {stand !== undefined && <p className="text-sm font-medium">{stand}</p>}
      <section aria-labelledby={headingId} className="space-y-1">
        <h3 id={headingId} className="text-xs font-semibold text-muted-foreground">
          {m.course}
        </h3>
        {started ? (
          course.map((pass) => (
            <PassItem key={pass.n} pass={pass} questions={questions} backlog={backlog} now={now} />
          ))
        ) : (
          <p className="text-sm text-muted-foreground">{m.noCourse}</p>
        )}
      </section>
    </>
  );
}
