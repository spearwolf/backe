import type { Attachment } from '@backe/core/schemas.ts';
import {
  type DragEvent,
  type ReactNode,
  type Ref,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { m as app } from '../app/app.messages.ts';
import { IssueDetailModel } from '../app/issue-detail.ts';
import { ErrorAlert } from '../components/ErrorPage.tsx';
import { Attachments } from '../components/issue/Attachments.tsx';
import { DependencySection } from '../components/issue/DependencySection.tsx';
import {
  DecisionAnswer,
  DecisionsFor,
  isOpenDecision,
  isYourDecision,
} from '../components/issue/edit/DecisionAnswer.tsx';
import { DescriptionEditor } from '../components/issue/edit/DescriptionEditor.tsx';
import { IssueActions } from '../components/issue/edit/IssueActions.tsx';
import { TitleEditor } from '../components/issue/edit/TitleEditor.tsx';
import { useAttachmentUpload, useUploader } from '../components/issue/edit/upload.ts';
import { useFocusRescue } from '../components/issue/edit/use-focus-return.ts';
import { IssueFields, IssueProps } from '../components/issue/IssueFields.tsx';
import { IssueRelations } from '../components/issue/IssueRelations.tsx';
import { CopyValue } from '../components/issue/parts.tsx';
import { Timeline } from '../components/issue/Timeline.tsx';
import { Button } from '../components/ui/button.tsx';
import { fetchAttachments, fetchIssue } from '../data/issue-api.ts';
import { useStore } from '../data/store-context.tsx';
import { useSignal } from '../data/use-signal.ts';
import { useWrites, WriteContext } from '../data/write-context.tsx';
import { useMediaQuery } from '../lib/use-media-query.ts';
import { useOwned } from '../lib/use-owned.ts';
import { cn } from '../lib/utils.ts';
import { m } from './issue.messages.ts';

const NO_ATTACHMENTS: readonly Attachment[] = [];

/** Behält den letzten definierten Wert: Nach dem Löschen stehen die letzten Daten weiter da. */
function useLast<T>(value: T | undefined): T | undefined {
  const ref = useRef(value);
  if (value !== undefined) ref.current = value;
  return ref.current;
}

/** Pfad der Working Copy aus dem Kontext des Stores (`context.backlog.root`). */
function workingCopy(context: Record<string, unknown>): string | undefined {
  const backlog = context.backlog;
  if (typeof backlog !== 'object' || backlog === null) return undefined;
  const root = (backlog as { root?: unknown }).root;
  return typeof root === 'string' ? root : undefined;
}

type Props = { backlog: string; id: string; onClose: (id: string) => void };

const hasFiles = (e: DragEvent): boolean => e.dataTransfer.types.includes('Files');

/** Ab dieser Breite zwei Spalten (ui.md §2.9 »Aufbau«), Tailwinds `lg`. */
export const WIDE_LAYOUT = '(min-width: 64rem)';

type Column = 'side' | 'main';

/**
 * Ein Teil des Tabs; ohne Inhalt fällt er samt Abstand weg. Breit steht er in seiner Spalte: Die
 * Seitenspalte (24 rem) floatet rechts, die Hauptspalte hält 1,5 rem Abstand zu ihr; `first` ist
 * der oberste Teil seiner Spalte.
 */
function Part(props: {
  name: string;
  column: Column;
  wide: boolean;
  first: boolean;
  children: ReactNode;
  ref?: Ref<HTMLDivElement>;
}) {
  const { wide, column, first } = props;
  return (
    <div
      ref={props.ref}
      data-part={props.name}
      data-column={column}
      className={cn(
        'min-w-0 empty:hidden',
        wide && (column === 'side' ? 'float-right clear-right w-96' : 'mr-[25.5rem]'),
        wide && !first && 'mt-6',
      )}
    >
      {props.children}
    </div>
  );
}

/**
 * Der Tab Issue (ui.md §2.9): Felder, Beziehungen, Beschreibung, Zeitleiste. Mit Schreibrecht
 * (`useWrites().canWrite`) tragen Titel, Felder, Beschreibung und Kommentare ihre Editoren, und
 * Dateien, die auf den Tab fallen, werden Anhänge.
 */
export function IssueView({ backlog, id, onClose }: Props) {
  const store = useStore();
  const create = useCallback(
    (issueId: string) =>
      new IssueDetailModel(store, issueId, {
        issue: (x) => fetchIssue(backlog, x),
        attachments: (x) => fetchAttachments(backlog, x),
      }),
    [store, backlog],
  );
  const model = useOwned(id, create);
  if (model === undefined) return null;
  return <IssueBody model={model} backlog={backlog} id={id} onClose={onClose} />;
}

function IssueBody({ model, backlog, id, onClose }: Props & { model: IssueDetailModel }) {
  const store = useStore();
  const state = useSignal(model.state);
  const current = useSignal(model.relations);
  const live = useSignal(store.issues.get(id));
  const config = useSignal(store.config);
  const context = useSignal(store.context);
  const issue = useLast(live);
  const relations = useLast(current);
  const ready = useLast(state.status === 'ready' ? state : undefined);

  const attachments = issue?.attachments ?? NO_ATTACHMENTS;
  // Stabil, solange sich Anhänge nicht ändern: Sonst parst jedes Patch das ganze Markdown neu.
  const markdownIssue = useMemo(() => ({ id, attachments }), [id, attachments]);
  const deleted = state.status === 'deleted';
  const access = useWrites();
  // Ein gelöschtes Issue bleibt sichtbar, bearbeiten lässt es sich nicht mehr.
  const fieldAccess = useMemo(
    () => (deleted && access.canWrite ? { ...access, canWrite: false } : access),
    [access, deleted],
  );
  // Ein Uploader je Tab: Alle Uploads laufen nacheinander hindurch und bekommen eindeutige Namen.
  const uploads = useAttachmentUpload(useUploader(id));
  const [dropping, setDropping] = useState(false);
  const droppable = fieldAccess.canWrite;
  // Nach dem Löschen sind die Bedienelemente weg; stand der Fokus im Tab, geht er an »Tab schließen«.
  const tab = useRef<HTMLElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  // Verschwindet eine beantwortete Entscheidung samt Fokus, geht er an die nächste offene, sonst
  // an das erste Element mit `data-focus-return` im Tab, bei einem erledigten Issue »Wiedereröffnen«.
  const rescue = useFocusRescue<HTMLDivElement>(
    () => tab.current?.querySelector<HTMLElement>('[data-focus-return]:not([disabled])') ?? null,
  );
  const wide = useMediaQuery(WIDE_LAYOUT);
  useEffect(() => {
    if (!deleted) return;
    const active = document.activeElement;
    const lost = active === null || active === document.body;
    if (lost || (tab.current?.contains(active) ?? false)) closeButton.current?.focus();
  }, [deleted]);

  if (state.status === 'error') {
    return (
      <section className="max-w-xl p-4">
        <ErrorAlert title={m.loadFailed} message={state.error.message} hint={state.error.hint} />
      </section>
    );
  }
  const detail = ready?.detail;
  const body = detail === undefined ? undefined : (detail.body ?? '');

  // Ohne `preventDefault` beim Darüberziehen löst der Browser kein `drop` aus.
  const dragHandlers = droppable
    ? {
        onDragOver: (e: DragEvent) => {
          if (!hasFiles(e)) return;
          e.preventDefault();
          setDropping(true);
        },
        onDragLeave: (e: DragEvent) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false);
        },
        // Fängt ein Editor das Ablegen selbst ab (Bild in den Text), endet die Drop-Fläche trotzdem.
        onDropCapture: () => setDropping(false),
        onDrop: (e: DragEvent) => {
          if (!hasFiles(e)) return;
          e.preventDefault();
          uploads.add(Array.from(e.dataTransfer.files));
        },
      }
    : {};

  // In der Reihenfolge des schmalen Bildes (ui.md §2.9 »Aufbau«).
  const parts: { name: string; column: Column; node: ReactNode; ref?: Ref<HTMLDivElement> }[] = [
    {
      name: 'fields',
      column: 'side',
      node: issue !== undefined && (
        <IssueFields
          issue={issue}
          backlog={backlog}
          parents={relations?.parents ?? []}
          // `last_reason` kommt vom Server und kann nach einem Wechsel im Store schon überholt sein.
          reason={detail?.last_reason?.to === issue.state ? detail.last_reason.body : undefined}
          markdownIssue={markdownIssue}
        />
      ),
    },
    {
      name: 'decision',
      column: 'side',
      ref: rescue,
      node: issue !== undefined && (
        <>
          <DecisionAnswer issue={issue} body={body} />
          <DecisionsFor ids={issue.blocked_by ?? []} backlog={backlog} own={issue.id} />
        </>
      ),
    },
    {
      name: 'description',
      column: 'main',
      node: (
        <DescriptionEditor
          id={id}
          template={
            isOpenDecision(issue, config?.version)
              ? { yours: isYourDecision(issue, access.me, config?.version) }
              : undefined
          }
          body={body}
          backlog={backlog}
          issue={markdownIssue}
          uploads={uploads}
        />
      ),
    },
    {
      name: 'relations',
      column: 'side',
      node: issue !== undefined && relations !== undefined && (
        <IssueRelations issue={issue} relations={relations} backlog={backlog} />
      ),
    },
    {
      name: 'props',
      column: 'side',
      node: issue !== undefined && (
        <IssueProps issue={issue} backlog={backlog} declared={config?.props} />
      ),
    },
    {
      name: 'attachments',
      column: 'main',
      node: (
        <Attachments
          attachments={ready?.attachments ?? []}
          backlog={backlog}
          id={id}
          root={workingCopy(context)}
          issue={markdownIssue}
          {...(fieldAccess.canWrite ? { uploads } : {})}
        />
      ),
    },
    {
      name: 'dependencies',
      column: 'main',
      // Ein gelöschtes Issue hat keine Kanten mehr, die der Abschnitt live zeigen könnte.
      // `key`: Aufgeklapptes und Sichtbarkeit gehören zu einem Issue, nicht zum Tab.
      node: !deleted && <DependencySection key={id} id={id} backlog={backlog} />,
    },
    {
      name: 'timeline',
      column: 'main',
      node: detail !== undefined && (
        <Timeline
          id={id}
          comments={detail.comments ?? []}
          backlog={backlog}
          issue={markdownIssue}
          uploads={uploads}
        />
      ),
    },
  ];
  const side = parts.filter((p) => p.column === 'side');
  const main = parts.filter((p) => p.column === 'main');

  return (
    <section
      ref={tab}
      className="relative space-y-4 p-4"
      aria-busy={state.status === 'loading'}
      {...dragHandlers}
    >
      {droppable && dropping && (
        <div className="pointer-events-none absolute inset-2 z-10 flex items-center justify-center rounded-md border-2 border-dashed border-primary bg-background/80 text-sm font-medium">
          {m.dropFiles}
        </div>
      )}
      {deleted && (
        <div role="status" className="flex items-center gap-3 rounded-md border p-3 text-sm">
          <span className="font-semibold">{app.deleted}</span>
          <span className="text-muted-foreground">{m.deletedNotice}</span>
          <Button
            ref={closeButton}
            type="button"
            variant="outline"
            size="sm"
            onClick={() => onClose(id)}
          >
            {m.closeTab}
          </Button>
        </div>
      )}
      {state.status === 'loading' && <p role="status">{app.loading}</p>}
      <WriteContext.Provider value={fieldAccess}>
        <div className={cn('space-y-4', deleted && 'opacity-60')}>
          <header className="space-y-2">
            <CopyValue value={id} label={m.copyId} />
            {issue === undefined ? (
              <h1 className="text-xl font-semibold">
                <span className="font-mono">{id}</span>
              </h1>
            ) : (
              <>
                <TitleEditor issue={issue} />
                <IssueActions issue={issue} />
              </>
            )}
          </header>
          {/* Schmal untereinander, im DOM in der Reihenfolge des Bildes, damit Fokus und
              Screenreader ihm folgen; breit erst die Seitenspalte, dann die Hauptspalte
              (ui.md §2.9 »Aufbau«). Dieselben Schlüssel in einem Container: Ein Wechsel der Breite
              ordnet um, ohne Entwürfe neu zu mounten. */}
          <div className={wide ? 'flow-root' : 'flex flex-col gap-6'}>
            {(wide ? [...side, ...main] : parts).map((p) => (
              <Part
                key={p.name}
                name={p.name}
                column={p.column}
                wide={wide}
                first={p === side[0] || p === main[0]}
                ref={p.ref}
              >
                {p.node}
              </Part>
            ))}
          </div>
        </div>
      </WriteContext.Provider>
    </section>
  );
}
