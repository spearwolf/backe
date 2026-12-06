import { isGitRef, isRepoName } from '@backe/core/names.ts';
import type { RepoCheckJson, RepoJson, WriteResultJson } from '@backe/ui/api.ts';
import { CircleX, Info, TriangleAlert } from 'lucide-react';
import { type FormEvent, useEffect, useState } from 'react';
import { EMPTY_FILTER, listFilterSearch } from '../../app/list-filter.ts';
import { useLinkClick } from '../../app/router.ts';
import { routeHref } from '../../app/routes.ts';
import type { SettingsSection as Section } from '../../app/settings-model.ts';
import { repoReferences } from '../../app/settings-model.ts';
import { useStore } from '../../data/store-context.tsx';
import { useSignal } from '../../data/use-signal.ts';
import { useWrites } from '../../data/write-context.tsx';
import { formatDate } from '../../lib/format.ts';
import { Markdown } from '../../markdown/index.tsx';
import { m } from '../../views/settings.messages.ts';
import { RepoPath } from '../issue/RepoPath.tsx';
import { Button } from '../ui/button.tsx';
import { ActionError } from '../write/ActionError.tsx';
import { ConfirmDialog } from '../write/ConfirmDialog.tsx';
import { useAction } from '../write/use-action.ts';
import { type DialogFocus, useDialogFocus } from './dialog-focus.ts';
import { TextAreaField, TextField } from './fields.tsx';
import { ReferenceList, useAllIssues } from './references.tsx';
import { type SectionFrame, SettingsSection, sectionId } from './SettingsSection.tsx';

type Level = RepoCheckJson['repos'][number]['findings'][number]['level'];

const LEVELS: Record<Level, { icon: typeof Info; label: () => string; destructive: boolean }> = {
  error: { icon: CircleX, label: () => m.levelError, destructive: true },
  warning: { icon: TriangleAlert, label: () => m.levelWarning, destructive: false },
  info: { icon: Info, label: () => m.levelInfo, destructive: false },
};

/** Dialog »Hinzufügen«; nur zum Öffnen gemountet, damit jedes Mal leer begonnen wird. */
function AddDialog({
  section,
  focus,
  onOpenChange,
  onAdded,
}: {
  section: Section;
  focus: DialogFocus;
  onOpenChange: (open: boolean) => void;
  onAdded: (result: WriteResultJson) => void;
}) {
  const { writes } = useWrites();
  const { busy, error, run } = useAction();
  const [path, setPath] = useState('');
  const [url, setUrl] = useState('');
  const [force, setForce] = useState(false);
  const [name, setName] = useState('');
  const [ref, setRef] = useState('');
  const [description, setDescription] = useState('');
  const formId = `${sectionId(section)}-add-form`;
  const nameError = name !== '' && !isRepoName(name) ? m.invalidRepoName : undefined;
  const refError = ref !== '' && !isGitRef(ref) ? m.invalidRepoRef : undefined;
  const blocked =
    (path.trim() === '' && url.trim() === '') || nameError !== undefined || refError !== undefined;

  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (blocked) return;
    // Leere optionale Felder gehen nicht mit: Der Server leitet den Namen selbst ab.
    const args = {
      ...(path.trim() === '' ? {} : { path: path.trim() }),
      ...(url.trim() === '' ? {} : { url: url.trim() }),
      ...(name === '' ? {} : { name }),
      ...(ref === '' ? {} : { ref }),
      ...(description.trim() === '' ? {} : { description }),
      ...(force ? { force } : {}),
    };
    void run(async () => onAdded(await writes.run('repo_add', args))).then((ok) => {
      if (ok) onOpenChange(false);
    });
  };

  return (
    <ConfirmDialog
      open
      title={m.addRepoTitle}
      confirmLabel={m.addRepo}
      busy={busy}
      confirmDisabled={blocked}
      error={error}
      formId={formId}
      onOpenChange={onOpenChange}
      onCloseAutoFocus={focus.onCloseAutoFocus}
    >
      <form id={formId} onSubmit={submit} className="space-y-3">
        <TextField
          label={m.repoPath}
          hint={m.repoPathHint}
          value={path}
          onChange={setPath}
          disabled={busy}
          mono
          autoFocus
        />
        <TextField label={m.repoUrl} value={url} onChange={setUrl} disabled={busy} />
        <TextField
          label={m.repoName}
          hint={m.repoNameHint}
          error={nameError}
          value={name}
          onChange={setName}
          disabled={busy}
          mono
        />
        <TextField
          label={m.repoRef}
          hint={m.repoRefHint}
          error={refError}
          value={ref}
          onChange={setRef}
          disabled={busy}
          mono
        />
        <TextAreaField
          label={m.repoDescription}
          value={description}
          onChange={setDescription}
          disabled={busy}
        />
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={force}
            className="size-4 accent-primary"
            disabled={busy}
            onChange={(e) => setForce(e.target.checked)}
          />
          {m.repoForce}
        </label>
      </form>
    </ConfirmDialog>
  );
}

/** Bestätigung zum Entfernen; solange Issues das Repo nennen, bleibt »Entfernen« gesperrt. */
function RemoveDialog({
  name,
  focus,
  onOpenChange,
}: {
  name: string;
  focus: DialogFocus;
  onOpenChange: (o: boolean) => void;
}) {
  const { writes } = useWrites();
  const references = repoReferences(useAllIssues(), name);
  const { busy, error, run } = useAction();
  return (
    <ConfirmDialog
      open
      destructive
      title={m.removeRepoTitle(name)}
      confirmLabel={m.removeRepo}
      busy={busy}
      confirmDisabled={references.length > 0}
      error={error}
      onConfirm={() => {
        // Mit dem Repo verschwindet seine Zeile samt Auslöser (siehe `useDialogFocus`).
        focus.arm(true);
        void run(() => writes.run('repo_rm', { name })).then((ok) => {
          if (ok) onOpenChange(false);
          else focus.arm(false);
        });
      }}
      onOpenChange={onOpenChange}
      onCloseAutoFocus={focus.onCloseAutoFocus}
    >
      {references.length > 0 && (
        <div className="space-y-2">
          <p className="text-sm">{m.repoStillReferenced}</p>
          <ReferenceList ids={references} />
        </div>
      )}
    </ConfirmDialog>
  );
}

function RepoRow({
  name,
  canWrite,
  onRemove,
}: {
  name: string;
  canWrite: boolean;
  onRemove: (name: string, trigger: HTMLElement) => void;
}) {
  const store = useStore();
  const repo: RepoJson | undefined = useSignal(store.repos.get(name));
  const { backlog } = useWrites();
  const go = useLinkClick();
  if (repo === undefined) return null;
  const href =
    routeHref({ kind: 'backlog', backlog }) + listFilterSearch({ ...EMPTY_FILTER, repos: [name] });
  return (
    <li className="space-y-1 rounded-md border p-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <a
          href={href}
          onClick={go(href)}
          className="rounded-sm font-mono text-sm font-medium outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
        >
          {name}
        </a>
        <span className="min-w-0 break-all text-sm text-muted-foreground">{repo.url ?? '—'}</span>
        {repo.path !== undefined && (
          <code className="min-w-0 break-all font-mono text-xs">{repo.path}</code>
        )}
        {repo.default_ref !== undefined && (
          <code className="font-mono text-xs">{repo.default_ref}</code>
        )}
        {canWrite && (
          <span className="ml-auto flex items-center gap-2">
            <RepoPath name={name} />
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-label={m.removeRepoOf(name)}
              onClick={(e) => onRemove(name, e.currentTarget)}
            >
              {m.removeRepo}
            </Button>
          </span>
        )}
      </div>
      {repo.body !== undefined && repo.body.trim() !== '' && (
        <Markdown source={repo.body} backlog={backlog} className="text-sm" />
      )}
    </li>
  );
}

/** Hinweise und Warnungen des letzten Hinzufügens, wie der Server sie meldet (Tool-Texte, englisch). */
function AddMessages({ result }: { result: WriteResultJson | undefined }) {
  const texts = [...(result?.notices ?? []).map((n) => n.message), ...(result?.warnings ?? [])];
  // Die Live-Region steht immer da: Erst eingefügte Regionen lesen Screenreader oft nicht vor.
  return (
    <div
      role="log"
      aria-live="polite"
      aria-label={m.addResults}
      className="text-sm text-muted-foreground"
    >
      {texts.length > 0 && (
        <ul className="list-disc pl-5">
          {texts.map((text, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: feste Liste einer Antwort, nie umsortiert; Texte können sich wiederholen
            <li key={i}>{text}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

function summary(result: RepoCheckJson): string {
  const findings = result.repos.reduce((n, repo) => n + repo.findings.length, 0);
  if (findings > 0) return m.checkFindings(findings);
  // Ohne Befunde sagt die Zusammenfassung, dass unten trotzdem Hinweise stehen.
  const notices = result.notices?.length ?? 0;
  return notices === 0 ? m.checkClean : m.checkOnlyNotices(notices);
}

function CheckResult({ result }: { result: RepoCheckJson }) {
  return (
    <section aria-label={m.checkResults} className="space-y-3">
      <ul className="space-y-2">
        {result.repos.map((repo) => (
          <li
            key={repo.name}
            aria-label={repo.name}
            className="space-y-1 rounded-md border p-3 text-sm"
          >
            <span className="font-mono font-medium">{repo.name}</span>
            {repo.findings.length === 0 ? (
              <p className="text-muted-foreground">{m.checkClean}</p>
            ) : (
              <ul className="space-y-0.5">
                {repo.findings.map((f, i) => {
                  const { icon: Icon, label, destructive } = LEVELS[f.level];
                  return (
                    // biome-ignore lint/suspicious/noArrayIndexKey: feste Liste einer Antwort, nie umsortiert; Befunde können sich wiederholen
                    <li key={i} className="flex items-start gap-2">
                      <Icon
                        aria-hidden="true"
                        className={`mt-0.5 size-4 shrink-0 ${destructive ? 'text-destructive' : 'text-muted-foreground'}`}
                      />
                      <span className="font-medium">{label()}</span>
                      <span>{f.message}</span>
                    </li>
                  );
                })}
              </ul>
            )}
            {repo.github !== undefined && (
              <p className="text-muted-foreground">
                {m.githubInfo(repo.github.visibility, repo.github.archived)}
              </p>
            )}
            {repo.cached !== undefined && (
              <p className="text-muted-foreground">{m.cachedFrom(formatDate(repo.cached))}</p>
            )}
          </li>
        ))}
      </ul>
      {result.notices !== undefined && result.notices.length > 0 && (
        <div className="space-y-1 text-sm">
          <h3 className="font-semibold">{m.checkNotices}</h3>
          <ul className="list-disc pl-5 text-muted-foreground">
            {result.notices.map((n, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: feste Liste einer Antwort, nie umsortiert; Texte können sich wiederholen
              <li key={i}>{n.message}</li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

/**
 * Abschnitt Repositories (ui.md §2.10): Liste mit Beschreibung, mit Schreibrecht lokalem Pfad,
 * »Hinzufügen«, »Entfernen« und »Prüfen«. Er setzt seinen Rahmen selbst, weil die Aktionen im Kopf
 * stehen und das Prüf-Ergebnis (flüchtig, nur hier im Zustand) im Körper.
 */
export function ReposSection({ id, title, folded, onToggle }: SectionFrame) {
  const store = useStore();
  const { writes, canWrite } = useWrites();
  const keys = useSignal(store.repos.keys);
  const names = [...keys].sort();
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<string>();
  const [remote, setRemote] = useState(false);
  const [result, setResult] = useState<RepoCheckJson>();
  const [added, setAdded] = useState<WriteResultJson>();
  const check = useAction();
  // Ein Repo, das per Patch verschwand und wiederkommt, öffnet den alten Dialog nicht wieder.
  useEffect(() => {
    if (removing !== undefined && !keys.includes(removing)) setRemoving(undefined);
  }, [removing, keys]);
  // Nach einem Entfernen verschwindet der Auslöser mit der Zeile; der Fokus geht an »Hinzufügen«.
  const addId = `${sectionId(id)}-add`;
  const focus = useDialogFocus(addId);
  const openRemove = (name: string, trigger: HTMLElement): void => {
    focus.opened(trigger);
    setRemoving(name);
  };

  const runCheck = (): void => {
    // Status und Ergebnis stehen im Körper; ein eingeklappter Abschnitt klappt dafür auf.
    if (folded) onToggle();
    void check.run(async () =>
      setResult(await writes.run('repo_check', remote ? { remote: true } : {})),
    );
  };

  const actions = canWrite ? (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={remote}
          className="size-4 accent-primary"
          onChange={(e) => setRemote(e.target.checked)}
        />
        {m.checkRemote}
      </label>
      <Button type="button" variant="outline" size="sm" disabled={check.busy} onClick={runCheck}>
        {m.checkRepos}
      </Button>
      <Button
        id={addId}
        type="button"
        size="sm"
        onClick={(e) => {
          focus.opened(e.currentTarget);
          // Hinweise des letzten Hinzufügens gelten nicht für das nächste.
          setAdded(undefined);
          setAdding(true);
        }}
      >
        {m.addRepo}
      </Button>
    </div>
  ) : undefined;

  const overlays = (
    <>
      {adding && (
        <AddDialog section={id} focus={focus} onOpenChange={setAdding} onAdded={setAdded} />
      )}
      {/* Verschwindet das Repo per Patch, schließt sich der Dialog mit ihm. */}
      {removing !== undefined && keys.includes(removing) && (
        <RemoveDialog
          name={removing}
          focus={focus}
          onOpenChange={(open) => !open && setRemoving(undefined)}
        />
      )}
    </>
  );

  return (
    <SettingsSection
      id={id}
      title={title}
      folded={folded}
      onToggle={onToggle}
      actions={actions}
      overlays={overlays}
    >
      <div className="space-y-4">
        {names.length === 0 ? (
          <p className="text-sm text-muted-foreground">{m.noRepos}</p>
        ) : (
          <ul aria-label={m.repoList} className="space-y-2">
            {names.map((name) => (
              <RepoRow key={name} name={name} canWrite={canWrite} onRemove={openRemove} />
            ))}
          </ul>
        )}
        {/* Nur die Zusammenfassung ist Live-Region; die Liste liest, wer sie ansteuert. Die Region steht immer da. */}
        <p role="status" className="text-sm font-medium">
          {result === undefined ? '' : summary(result)}
        </p>
        {result !== undefined && <CheckResult result={result} />}
        <AddMessages result={added} />
        <ActionError error={check.error} />
      </div>
    </SettingsSection>
  );
}
