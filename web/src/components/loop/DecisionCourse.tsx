/**
 * Verlauf einer Entscheidung in der Schnellansicht (ui.md §2.18), über dem Antwort-Block: wann und
 * von wem sie gestellt wurde (bei einer Rückfrage in welchem Schritt und Durchgang des fragenden
 * Issues), der Lauf der Triage mit seinem Ergebnis, ein Veto, die Antwort. Der Stand kommt aus
 * `DecisionNode`, damit Knoten und Verlauf einig bleiben; der Verlauf nennt, wie es dazu kam.
 */

import { askRun } from '@backe/core/decision.ts';
import type { Issue } from '@backe/core/schemas.ts';
import type { BacklogSnapshot } from '@backe/store/snapshot.ts';
import type { LoopJson } from '@backe/ui/api.ts';
import {
  Ban,
  Check,
  CircleX,
  Forward,
  Hourglass,
  type LucideIcon,
  MessageCircleQuestion,
  RotateCcw,
} from 'lucide-react';
import { type ReactNode, useId, useMemo } from 'react';
import { type DecisionNode, loopCourse, triageRunOf } from '../../app/loop-model.ts';
import { formatTime } from '../../lib/format.ts';
import { m } from '../../views/loop.messages.ts';
import { Author } from '../issue/parts.tsx';
import { Span } from './Course.tsx';
import { IssueLink } from './IssueLink.tsx';
import { STATUSES, StatusIcon } from './loop-badges.tsx';

const icon = (Icon: LucideIcon) => <Icon className="size-3.5 shrink-0" aria-hidden="true" />;

function Item({ mark, children }: { mark: ReactNode; children: ReactNode }) {
  return (
    <li className="flex flex-wrap items-center gap-x-2">
      {mark}
      {children}
    </li>
  );
}

function At({ iso }: { iso: string }) {
  return (
    <time dateTime={iso} className="whitespace-nowrap text-muted-foreground">
      {formatTime(iso)}
    </time>
  );
}

export function DecisionCourse(props: {
  backlog: string;
  node: DecisionNode;
  issue: Issue;
  state: LoopJson;
  snapshot: BacklogSnapshot;
}) {
  const { backlog, node, issue, state, snapshot } = props;
  const headingId = useId();
  const by = issue.props?.['backstube.asked_by'];
  const route = issue.props?.['backstube.route'];
  const ask = askRun(issue);
  // Der Schritt des fragenden Issues, dessen Lauf die Frage gestellt hat.
  const step = useMemo(() => {
    if (typeof by !== 'string' || typeof ask !== 'string') return undefined;
    const course = loopCourse(state, by, snapshot.issues.get(by)?.data).course;
    for (const pass of course) {
      const hit = pass.steps.find((s) => s.runs.some((r) => r.id === ask));
      if (hit !== undefined) return m.courseHead(hit.phase, pass.n);
    }
    return undefined;
  }, [state, snapshot, by, ask]);
  const run = triageRunOf(snapshot, state, issue, node.at);
  const when = node.at === undefined ? null : <At iso={node.at} />;
  const { stand } = node;
  return (
    <section aria-labelledby={headingId} className="space-y-1">
      <h3 id={headingId} className="text-xs font-semibold text-muted-foreground">
        {m.decisionCourse}
      </h3>
      <ol className="space-y-1 text-sm">
        <Item mark={icon(MessageCircleQuestion)}>
          <span>{m.decisionAsked}</span>
          <At iso={issue.created} />
          <span className="text-muted-foreground">{m.decisionBy}</span>
          {typeof by === 'string' ? (
            <IssueLink backlog={backlog} id={by} />
          ) : (
            <Author handle={issue.creator} />
          )}
          {step !== undefined && <span className="text-muted-foreground">{step}</span>}
        </Item>
        {run !== undefined && (
          <Item mark={<StatusIcon status={run.status} />}>
            <span>{m.roleTriage}</span>
            <span className="font-mono text-xs">{run.slot}</span>
            <span className="whitespace-nowrap text-muted-foreground">
              <Span from={run.started_at} to={run.ended_at} />
            </span>
            <span>{STATUSES[run.status].label()}</span>
          </Item>
        )}
        {route === 'escalated' && (
          <Item mark={icon(Forward)}>
            <span>{m.decisionEscalated}</span>
          </Item>
        )}
        {(issue.props?.['backstube.vetoed'] === true || stand === 'vetoed') && (
          <Item mark={icon(RotateCcw)}>
            <span>{m.decisionVetoed}</span>
          </Item>
        )}
        {stand === 'pending' && (
          <Item mark={icon(Hourglass)}>
            <span>{m.decisionPending}</span>
          </Item>
        )}
        {(stand === 'triaged' || stand === 'invalid') && (
          <Item mark={icon(stand === 'invalid' ? CircleX : Check)}>
            <span>
              {m.decisionByTriage(stand === 'invalid' ? m.triageInvalid : (node.chosen ?? ''))}
            </span>
            {when}
          </Item>
        )}
        {stand === 'answered' && (
          <Item mark={icon(Check)}>
            <span>{m.decisionAnswered(node.chosen ?? '', node.who)}</span>
            {when}
          </Item>
        )}
        {stand === 'cancelled' && (
          <Item mark={icon(Ban)}>
            <span>{m.outcomeCancelled}</span>
            {when}
          </Item>
        )}
      </ol>
    </section>
  );
}
