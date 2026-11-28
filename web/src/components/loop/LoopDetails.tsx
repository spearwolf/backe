/**
 * Details eines Knotens im Tab Loop (ui.md §2.18), als schließbares Seitenpanel: die Phasenläufe
 * mit Start, Ende, Slot, Harness und Ergebnis, die Runden mit Art und Fingerprint, die
 * Prozessfragen (`backstube.choices`) und Links auf Issue-Tab, Session und Feedback-Anhänge
 * (backstube.md §2.7.1).
 */
import type { FailureKind } from '@backe/loop/read-model-types.ts';
import { X } from 'lucide-react';
import { type ReactNode, useId } from 'react';
import { useLinkClick } from '../../app/router.ts';
import { routeHref } from '../../app/routes.ts';
import { attachmentUrl } from '../../data/issue-api.ts';
import type { LoopStore } from '../../data/loop-store.ts';
import { useStore } from '../../data/store-context.tsx';
import { useSignal } from '../../data/use-signal.ts';
import { formatDate } from '../../lib/format.ts';
import { m } from '../../views/loop.messages.ts';
import { Button } from '../ui/button.tsx';
import { StatusLabel } from './loop-badges.tsx';
import { SessionRef } from './SlotsPanel.tsx';

const KINDS: Record<FailureKind, () => string> = {
  conflict: () => m.kindConflict,
  verify_failed: () => m.kindVerifyFailed,
};

const TH = 'px-2 py-1 font-medium';
const TD = 'px-2 py-1';

function Part({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="space-y-1">
      <h3 id={id} className="text-xs font-semibold text-muted-foreground">
        {title}
      </h3>
      {children}
    </section>
  );
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="text-sm text-muted-foreground">{children}</p>;
}

function RunRow({ loop, id }: { loop: LoopStore; id: string }) {
  const run = useSignal(loop.runs.get(id));
  if (run === undefined) return null;
  return (
    <tr className="border-b">
      <td className={TD}>{run.phase}</td>
      <td className={`${TD} whitespace-nowrap`}>
        <time dateTime={run.started_at}>{formatDate(run.started_at)}</time>
      </td>
      <td className={`${TD} whitespace-nowrap`}>
        {run.ended_at !== undefined && (
          <time dateTime={run.ended_at}>{formatDate(run.ended_at)}</time>
        )}
      </td>
      <td className={`${TD} font-mono text-xs`}>{run.slot}</td>
      <td className={TD}>{run.harness}</td>
      <td className={`${TD} whitespace-nowrap`}>
        <StatusLabel status={run.status} />
      </td>
    </tr>
  );
}

function Runs({ loop, issue }: { loop: LoopStore; issue: string }) {
  // Die Schlüsselliste ändert sich mit neuen Läufen; Status und Ende liest jede Zeile live.
  const keys = useSignal(loop.runs.keys);
  const runs = keys
    .map((k) => loop.runs.server(k))
    .filter((r) => r?.issue === issue)
    .sort((a, b) => (a?.started_at ?? '').localeCompare(b?.started_at ?? ''));
  if (runs.length === 0) return <Empty>{m.noRuns}</Empty>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-sm">
        <thead className="text-xs text-muted-foreground">
          <tr className="border-b">
            <th scope="col" className={TH}>
              {m.colPhase}
            </th>
            <th scope="col" className={TH}>
              {m.colStart}
            </th>
            <th scope="col" className={TH}>
              {m.colEnd}
            </th>
            <th scope="col" className={TH}>
              {m.colSlot}
            </th>
            <th scope="col" className={TH}>
              {m.harness}
            </th>
            <th scope="col" className={TH}>
              {m.colResult}
            </th>
          </tr>
        </thead>
        <tbody>
          {runs.map((r) => r !== undefined && <RunRow key={r.id} loop={loop} id={r.id} />)}
        </tbody>
      </table>
    </div>
  );
}

function Rounds({ backlog, loop, issue }: { backlog: string; loop: LoopStore; issue: string }) {
  const rounds = useSignal(loop.rounds.get(issue))?.rounds ?? [];
  if (rounds.length === 0) return <Empty>{m.noRounds}</Empty>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-sm">
        <thead className="text-xs text-muted-foreground">
          <tr className="border-b">
            <th scope="col" className={TH}>
              {m.colRound}
            </th>
            <th scope="col" className={TH}>
              {m.colKind}
            </th>
            <th scope="col" className={TH}>
              {m.colFingerprint}
            </th>
            <th scope="col" className={TH}>
              {m.colFeedback}
            </th>
          </tr>
        </thead>
        <tbody>
          {rounds.map((r) => (
            <tr key={`${r.round}:${r.created_at}`} className="border-b">
              <td className={`${TD} font-mono text-xs`}>{r.round}</td>
              <td className={TD}>{KINDS[r.kind]()}</td>
              <td className={`${TD} max-w-40 truncate font-mono text-xs`} title={r.fingerprint}>
                {r.fingerprint}
              </td>
              <td className={TD}>
                {r.feedback !== undefined && (
                  <a
                    href={attachmentUrl(backlog, issue, r.feedback)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="font-mono text-xs underline underline-offset-2"
                  >
                    {r.feedback}
                  </a>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function Choices({ value }: { value: unknown }) {
  const entries = isRecord(value) ? Object.entries(value) : [];
  if (entries.length === 0) return <Empty>{m.noChoices}</Empty>;
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-sm">
      {entries.map(([question, answer]) => (
        <div key={question} className="contents">
          <dt className="font-mono text-xs text-muted-foreground">{question}</dt>
          <dd className="font-mono text-xs">
            {typeof answer === 'string' ? answer : JSON.stringify(answer)}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export function LoopDetails(props: {
  backlog: string;
  loop: LoopStore;
  id: string;
  onClose: () => void;
}) {
  const { backlog, loop, id, onClose } = props;
  const store = useStore();
  const issue = useSignal(store.issues.get(id));
  const go = useLinkClick();
  const href = routeHref({ kind: 'issue', backlog, id });
  const session = issue?.props?.['backstube.session'];
  return (
    <section aria-label={m.detailsOf(id)} className="min-w-0 space-y-3 rounded-md border p-2">
      <div className="flex items-start justify-between gap-2">
        <h2 className="min-w-0 text-sm font-semibold">
          <span className="font-mono text-xs">{id}</span>
          {issue !== undefined && <span className="block truncate">{issue.title}</span>}
        </h2>
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          aria-label={m.closeDetails}
          onClick={onClose}
        >
          <X aria-hidden="true" />
        </Button>
      </div>
      <div className="flex flex-col gap-0.5 text-sm">
        <a href={href} onClick={go(href)} className="underline underline-offset-2">
          {m.openIssue}
        </a>
        {typeof session === 'string' && session !== '' && <SessionRef value={session} />}
      </div>
      <Part title={m.runs}>
        <Runs loop={loop} issue={id} />
      </Part>
      <Part title={m.rounds}>
        <Rounds backlog={backlog} loop={loop} issue={id} />
      </Part>
      <Part title={m.choices}>
        <Choices value={issue?.props?.['backstube.choices']} />
      </Part>
    </section>
  );
}
