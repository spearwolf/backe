/** Dialoge des Abschnitts Sprints: Anlegen, Bearbeiten und Schließen. */
import { isSprintSlug } from '@backe/core/names.ts';
import type { SprintJson, ToolArgs } from '@backe/ui/api.ts';
import { type FormEvent, useState } from 'react';
import type { SettingsSection as Section } from '../../app/settings-model.ts';
import { useWrites } from '../../data/write-context.tsx';
import { m } from '../../views/settings.messages.ts';
import { ConfirmDialog } from '../write/ConfirmDialog.tsx';
import { useAction } from '../write/use-action.ts';
import type { DialogFocus } from './dialog-focus.ts';
import { Field, SELECT_CLASS, TextAreaField, TextField } from './fields.tsx';
import { sectionId } from './SettingsSection.tsx';

type SprintForm = { title: string; start: string; end: string; body: string };

/** Wie `SprintSchema`: Das Ende liegt nicht vor dem Start. `YYYY-MM-DD` vergleicht als Text. */
const endProblem = ({ start, end }: SprintForm): string | undefined =>
  start !== '' && end !== '' && end < start ? m.endBeforeStart : undefined;

/** Titel, Daten und Ziel: die Felder, die Anlegen und Bearbeiten teilen. */
function SprintFields({
  form,
  onChange,
  busy,
  titleHint,
}: {
  form: SprintForm;
  onChange: (patch: Partial<SprintForm>) => void;
  busy: boolean;
  /** Nur beim Anlegen: Ohne Titel gilt der Slug. Beim Bearbeiten ändert ein leerer Titel nichts. */
  titleHint?: string | undefined;
}) {
  return (
    <>
      <TextField
        label={m.fieldTitle}
        hint={titleHint}
        value={form.title}
        onChange={(title) => onChange({ title })}
        disabled={busy}
      />
      <div className="flex flex-wrap gap-3">
        <TextField
          label={m.sprintStart}
          type="date"
          value={form.start}
          onChange={(start) => onChange({ start })}
          disabled={busy}
          className="w-fit"
        />
        <TextField
          label={m.sprintEnd}
          type="date"
          error={endProblem(form)}
          value={form.end}
          onChange={(end) => onChange({ end })}
          disabled={busy}
          className="w-fit"
        />
      </div>
      <TextAreaField
        label={m.sprintGoal}
        value={form.body}
        onChange={(body) => onChange({ body })}
        disabled={busy}
      />
    </>
  );
}

/** Dialog »Hinzufügen«; nur zum Öffnen gemountet, damit jedes Mal leer begonnen wird. */
export function AddSprintDialog({
  section,
  focus,
  onOpenChange,
}: {
  section: Section;
  focus: DialogFocus;
  onOpenChange: (open: boolean) => void;
}) {
  const { writes } = useWrites();
  const { busy, error, run } = useAction();
  const [slug, setSlug] = useState('');
  const [form, setForm] = useState<SprintForm>({ title: '', start: '', end: '', body: '' });
  const formId = `${sectionId(section)}-add-form`;
  const slugMessage = slug !== '' && !isSprintSlug(slug) ? m.invalidSprintSlug : undefined;
  const blocked = !isSprintSlug(slug) || endProblem(form) !== undefined;

  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (blocked) return;
    const { title, start, end, body } = form;
    // Leere optionale Felder gehen nicht mit: Ohne Titel gilt der Slug.
    const args: ToolArgs['sprint_create'] = {
      slug,
      ...(title.trim() === '' ? {} : { title: title.trim() }),
      ...(start === '' ? {} : { start }),
      ...(end === '' ? {} : { end }),
      ...(body.trim() === '' ? {} : { body }),
    };
    void run(() => writes.run('sprint_create', args)).then((ok) => {
      if (ok) onOpenChange(false);
    });
  };

  return (
    <ConfirmDialog
      open
      title={m.addSprintTitle}
      confirmLabel={m.addSprint}
      busy={busy}
      confirmDisabled={blocked}
      error={error}
      formId={formId}
      onOpenChange={onOpenChange}
      onCloseAutoFocus={focus.onCloseAutoFocus}
    >
      <form id={formId} onSubmit={submit} className="space-y-3">
        <TextField
          label={m.sprintSlug}
          error={slugMessage}
          value={slug}
          onChange={setSlug}
          disabled={busy}
          mono
          autoFocus
        />
        <SprintFields
          form={form}
          onChange={(patch) => setForm((f) => ({ ...f, ...patch }))}
          busy={busy}
          titleHint={m.sprintTitleHint}
        />
      </form>
    </ConfirmDialog>
  );
}

/**
 * Dialog »Bearbeiten«: das Formular des Anlegens, vorbelegt aus dem Sprint, der Slug gesperrt.
 * Gesendet wird nur, was sich geändert hat; ein geleertes Datum geht als `null`, ein geleertes
 * Ziel als leerer Body. Der Titel lässt sich nicht leeren, ein leeres Feld ändert ihn nicht.
 */
export function EditSprintDialog({
  section,
  sprint,
  focus,
  onOpenChange,
}: {
  section: Section;
  sprint: SprintJson;
  focus: DialogFocus;
  onOpenChange: (open: boolean) => void;
}) {
  const { writes } = useWrites();
  const { busy, error, run } = useAction();
  // Der Stand beim Öffnen; die Datei endet auf ein Zeilenende, das Feld nicht.
  const [initial] = useState<SprintForm>(() => ({
    title: sprint.title,
    start: sprint.start ?? '',
    end: sprint.end ?? '',
    body: (sprint.body ?? '').replace(/\n$/, ''),
  }));
  const [form, setForm] = useState(initial);
  const formId = `${sectionId(section)}-edit-form`;
  const title = form.title.trim();
  const args: ToolArgs['sprint_update'] = {
    slug: sprint.slug,
    ...(title === '' || title === initial.title ? {} : { title }),
    ...(form.start === initial.start ? {} : { start: form.start === '' ? null : form.start }),
    ...(form.end === initial.end ? {} : { end: form.end === '' ? null : form.end }),
    ...(form.body === initial.body ? {} : { body: form.body }),
  };
  const blocked = Object.keys(args).length === 1 || endProblem(form) !== undefined;

  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (blocked) return;
    void run(() => writes.run('sprint_update', args)).then((ok) => {
      if (ok) onOpenChange(false);
    });
  };

  return (
    <ConfirmDialog
      open
      title={m.editSprintTitle(sprint.slug)}
      confirmLabel={m.saveSprint}
      busy={busy}
      confirmDisabled={blocked}
      error={error}
      formId={formId}
      onOpenChange={onOpenChange}
      onCloseAutoFocus={focus.onCloseAutoFocus}
    >
      <form id={formId} onSubmit={submit} className="space-y-3">
        <TextField label={m.sprintSlug} value={sprint.slug} onChange={() => {}} disabled mono />
        <SprintFields
          form={form}
          onChange={(patch) => setForm((f) => ({ ...f, ...patch }))}
          busy={busy}
        />
      </form>
    </ConfirmDialog>
  );
}

/** Dialog »Schließen« mit optionalem Nachfolger (`carry_over`) unter den anderen offenen Sprints. */
export function CloseSprintDialog({
  slug,
  others,
  focus,
  onOpenChange,
}: {
  slug: string;
  others: readonly string[];
  focus: DialogFocus;
  onOpenChange: (open: boolean) => void;
}) {
  const { writes } = useWrites();
  const { busy, error, run } = useAction();
  const [carry, setCarry] = useState('');
  // Ein Nachfolger, der per Patch schloss oder verschwand, gilt nicht mehr als gewählt.
  const target = others.includes(carry) ? carry : '';

  const confirm = (): void => {
    // Mit dem offenen Sprint verschwindet sein Knopf (siehe `useDialogFocus`).
    focus.arm(true);
    void run(() =>
      writes.run('sprint_close', target === '' ? { slug } : { slug, carry_over: target }),
    ).then((ok) => {
      if (ok) onOpenChange(false);
      else focus.arm(false);
    });
  };

  return (
    <ConfirmDialog
      open
      title={m.closeSprintTitle(slug)}
      confirmLabel={m.closeSprint}
      busy={busy}
      error={error}
      onConfirm={confirm}
      onOpenChange={onOpenChange}
      onCloseAutoFocus={focus.onCloseAutoFocus}
    >
      <Field label={m.carryOver} hint={m.carryOverHint}>
        {({ id, describedBy }) => (
          <select
            id={id}
            aria-describedby={describedBy}
            className={`${SELECT_CLASS} w-fit font-mono`}
            value={target}
            onChange={(e) => setCarry(e.target.value)}
            disabled={busy}
          >
            <option value="">{m.carryOverNone}</option>
            {others.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        )}
      </Field>
    </ConfirmDialog>
  );
}
