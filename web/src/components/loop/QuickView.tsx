/**
 * Schnellansicht im Tab Loop (ui.md §2.18): Stand eines Issues und die Entscheidungen, um die es
 * geht, zum Beantworten an Ort und Stelle; dazu eingeklappt die Phasenläufe mit Start, Ende, Slot,
 * Harness und Ergebnis, die Runden mit Art und Fingerprint, die Prozessfragen
 * (`backstube.choices`) und Links auf Session und Feedback-Anhänge (backstube.md §2.7.1).
 */
import { isSettled } from '@backe/core/state.ts';
import type { FailureKind } from '@backe/loop/read-model-types.ts';
import type { LoopJson } from '@backe/ui/api.ts';
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from 'react';
import { prerequisitesOf } from '../../app/dep-graph.ts';
import { loopNode } from '../../app/loop-model.ts';
import { useLinkClick } from '../../app/router.ts';
import { routeHref } from '../../app/routes.ts';
import { attachmentUrl, fetchIssue } from '../../data/issue-api.ts';
import type { LoopStore } from '../../data/loop-store.ts';
import { useStore } from '../../data/store-context.tsx';
import { useSignal } from '../../data/use-signal.ts';
import { useWrites } from '../../data/write-context.tsx';
import { formatDate } from '../../lib/format.ts';
import { cn } from '../../lib/utils.ts';
import { Markdown } from '../../markdown/index.tsx';
import { m } from '../../views/loop.messages.ts';
import { DecisionFor } from '../issue/edit/DecisionAnswer.tsx';
import { Author } from '../issue/parts.tsx';
import { StateIcon } from '../StateIcon.tsx';
import { Button } from '../ui/button.tsx';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '../ui/dialog.tsx';
import { ActionError } from '../write/ActionError.tsx';
import { useAction } from '../write/use-action.ts';
import { IssueLink } from './IssueLink.tsx';
import { MarkList, StatusLabel, Stepper, TONES } from './loop-badges.tsx';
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

/** Der Kommentar am jüngsten Wechsel nach `on_hold`; neu bei jeder Berührung des Issues. */
function useHoldReason(backlog: string, id: string): string | undefined {
  const touched = useSignal(useStore().touchCount(id));
  const [got, setGot] = useState<{ id: string; text: string | undefined }>();
  // biome-ignore lint/correctness/useExhaustiveDependencies: Jede Berührung (`touched`) lädt neu.
  useEffect(() => {
    let live = true;
    const set = (text: string | undefined) => live && setGot({ id, text });
    fetchIssue(backlog, id).then(
      (d) => set((d.comments ?? []).filter((c) => c.to === 'on_hold').at(-1)?.body),
      () => set(undefined),
    );
    return () => {
      live = false;
    };
  }, [backlog, id, touched]);
  return got?.id === id ? got.text : undefined;
}

function OnHold({ backlog, id }: { backlog: string; id: string }) {
  const { canWrite, writes } = useWrites();
  const { busy, error, run } = useAction();
  const reason = useHoldReason(backlog, id);
  return (
    <>
      <p>{m.qvOnHold}</p>
      {reason !== undefined && reason.trim() !== '' && (
        <div className="border-l-2 pl-2 text-muted-foreground">
          <Markdown source={reason} backlog={backlog} />
        </div>
      )}
      {canWrite && (
        <Button
          type="button"
          size="sm"
          disabled={busy}
          onClick={() => void run(() => writes.run('issue_resume', { id }))}
        >
          {m.qvResume}
        </Button>
      )}
      <ActionError error={error} />
    </>
  );
}

/**
 * Was der Mensch an einem Issue tun kann, das ihn braucht, ohne dass eine Entscheidung offen ist
 * (ui.md §2.18): zurückgestellt fortsetzen, an der Allowlist erlauben. Eine hängende Phase braucht
 * ihn nicht, denn die Backstube startet sie neu oder eskaliert; das steht ohne Akzent da.
 */
function NeedsYou({ backlog, id, loop }: { backlog: string; id: string; loop: LoopJson }) {
  const headingId = useId();
  const own = loop.attention.filter((a) => a.issue === id);
  const onHold = own.some((a) => a.kind === 'on_hold');
  const allowlist = own.find((a) => a.kind === 'allowlist');
  const stalled = own.some((a) => a.kind === 'stalled') && <p className="text-sm">{m.qvStalled}</p>;
  if (!onHold && allowlist === undefined) return stalled;
  const harness = loop.runs.filter((r) => r.issue === id).at(-1)?.harness ?? '<harness>';
  return (
    <>
      <section
        aria-labelledby={headingId}
        className="space-y-2 rounded-md border border-l-4 border-attention p-3 text-sm"
      >
        <h2 id={headingId} className="font-semibold text-attention">
          {m.qvTodo}
        </h2>
        {onHold && <OnHold backlog={backlog} id={id} />}
        {allowlist !== undefined && (
          <p>{m.qvAllowlist((allowlist.commands ?? []).join(', '), harness)}</p>
        )}
      </section>
      {stalled}
    </>
  );
}

/**
 * Schnellansicht eines Issues im Tab Loop (ui.md §2.18), als Dialog: ID, Titel, State, Ton,
 * Phasen-Stepper, Slot und Assignee, worauf es wartet, »Im Issue-Tab öffnen« und für jede offene
 * Entscheidung, um die es geht (das Issue selbst oder die in `blocked_by`), der Block aus
 * ui.md §2.9.6. Nach einer Antwort bleibt sie offen und zeigt live den neuen Stand. Eingeklappt
 * darunter Phasenläufe, Runden, Prozessfragen und Session.
 */
export function QuickView(props: {
  backlog: string;
  loop: LoopStore;
  id: string | undefined;
  onClose: () => void;
}) {
  const { backlog, loop, id, onClose } = props;
  return (
    <Dialog
      open={id !== undefined}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      {id !== undefined && <QuickContent backlog={backlog} loop={loop} id={id} />}
    </Dialog>
  );
}

function QuickContent({ backlog, loop, id }: { backlog: string; loop: LoopStore; id: string }) {
  const store = useStore();
  const issue = useSignal(store.issues.get(id));
  const snapshot = useSignal(store.toSnapshot);
  const state = useSignal(loop.toJson);
  const { me } = useWrites();
  const node = useMemo(
    () =>
      snapshot === undefined || state === undefined ? undefined : loopNode(snapshot, state, id, me),
    [snapshot, state, id, me],
  );
  const go = useLinkClick();
  const href = routeHref({ kind: 'issue', backlog, id });
  const session = issue?.props?.['backstube.session'];
  const tone = node === undefined ? undefined : TONES[node.tone];
  // Worauf es wartet (ui.md §3.12): offene Voraussetzungen aus `depends_on` und `blocked_by` und
  // offene Sub-Issues; ein unbekanntes Issue bleibt sichtbar.
  const open = (b: string) => {
    const blocker = snapshot?.issues.get(b)?.data;
    return blocker === undefined || !isSettled(blocker.state);
  };
  const waits =
    snapshot === undefined
      ? []
      : [...new Set(prerequisitesOf(snapshot, id, true).map((p) => p.id))].filter(open);
  // Zu beantworten sind die offenen Entscheidungen in `blocked_by` (ui.md §2.18).
  const blockers = (issue?.blocked_by ?? []).filter(open);
  // Ohne `DialogTrigger` gibt Radix den Fokus nicht zurück; wie in `ConfirmDialog` merkt sich die
  // Schnellansicht den Auslöser und fokussiert ihn beim Schließen wieder.
  const opener = useRef<HTMLElement | null>(null);
  return (
    <DialogContent
      aria-describedby={undefined}
      closeLabel={m.closeQuickView}
      onOpenAutoFocus={() => {
        opener.current =
          document.activeElement instanceof HTMLElement ? document.activeElement : null;
      }}
      onCloseAutoFocus={(event) => {
        if (opener.current?.isConnected !== true) return;
        event.preventDefault();
        opener.current.focus();
      }}
      className="max-h-[90vh] overflow-y-auto sm:max-w-2xl"
    >
      <DialogHeader>
        <DialogTitle className="pr-6 text-base leading-snug break-words">
          <span className="font-mono text-sm">{id}</span> {issue?.title ?? m.missing}
        </DialogTitle>
      </DialogHeader>
      {node !== undefined && tone !== undefined && (
        <p
          className={cn(
            'flex items-center gap-1 rounded-sm border-l-4 py-1 pl-2 text-sm font-medium',
            tone.color,
          )}
        >
          <tone.icon className="size-4 shrink-0 text-(--tone)" aria-hidden="true" />
          {tone.label(node)}
        </p>
      )}
      <dl className="grid grid-cols-[7rem_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
        {issue !== undefined && (
          <>
            <dt className="text-xs text-muted-foreground">{m.qvState}</dt>
            <dd>
              <StateIcon state={issue.state} />
            </dd>
          </>
        )}
        {node !== undefined && node.stepper.length > 0 && (
          <>
            <dt className="text-xs text-muted-foreground">{m.stepper}</dt>
            <dd className="min-w-0">
              <Stepper phases={node.stepper} />
            </dd>
          </>
        )}
        {node?.holder !== undefined && (
          <>
            <dt className="text-xs text-muted-foreground">{m.colSlot}</dt>
            <dd className="font-mono text-xs">{node.holder.handle}</dd>
          </>
        )}
        {issue?.assignee !== undefined && (
          <>
            <dt className="text-xs text-muted-foreground">{m.qvAssignee}</dt>
            <dd>
              <Author handle={issue.assignee} />
            </dd>
          </>
        )}
        {waits.length > 0 && (
          <>
            <dt className="text-xs text-muted-foreground">{m.qvWaitsOn}</dt>
            <dd className="flex flex-wrap gap-x-2">
              {waits.map((w) => (
                <IssueLink key={w} backlog={backlog} id={w} />
              ))}
            </dd>
          </>
        )}
        {node !== undefined && node.marks.length > 0 && (
          <>
            <dt className="text-xs text-muted-foreground">{m.colMarks}</dt>
            <dd>
              <MarkList marks={node.marks} />
            </dd>
          </>
        )}
      </dl>
      {state !== undefined && <NeedsYou backlog={backlog} id={id} loop={state} />}
      <a href={href} onClick={go(href)} className="text-sm underline underline-offset-2">
        {m.openIssue}
      </a>
      {[id, ...blockers].map((d) => (
        <DecisionFor key={d} id={d} backlog={backlog} />
      ))}
      <details>
        <summary className="cursor-pointer text-sm font-medium">{m.moreDetails}</summary>
        <div className="mt-2 space-y-3">
          {typeof session === 'string' && session !== '' && (
            <p className="text-sm">
              <SessionRef value={session} />
            </p>
          )}
          <Part title={m.runs}>
            <Runs loop={loop} issue={id} />
          </Part>
          <Part title={m.rounds}>
            <Rounds backlog={backlog} loop={loop} issue={id} />
          </Part>
          <Part title={m.choices}>
            <Choices value={issue?.props?.['backstube.choices']} />
          </Part>
        </div>
      </details>
    </DialogContent>
  );
}
