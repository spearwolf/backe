/**
 * Ein Backlog der Formatversion 1 mit Entscheidungen ohne Typ (`props.kind`), für die Umstellung
 * nach rueckfragen.md §2.11.6. Entsteht je Test über die echten Writes, nicht als statisches Repo.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setIdentity } from '../../src/context/registry.ts';
import type { ResolvedContext } from '../../src/context/resolve.ts';
import type { Operation } from '../../src/ops/operation.ts';
import { decideIssue } from '../../src/services/issues.ts';
import { executeWrite } from '../../src/services/write.ts';
import { BACKLOG_CONFIG } from '../../src/store/layout.ts';
import { type TestBacklog, testBacklog, testKey } from './git.ts';

export const OPTIONS = [
  { key: 'a', title: 'Nur Top-Level', consequence: 'Export bleibt flach.' },
  { key: 'b', title: 'Mit Sub-Issues', consequence: 'Export wird verschachtelt.' },
];

export type V1Backlog = {
  b: TestBacklog;
  /** Kontext je Handle: `spw` (Admin), `bob` (Mensch), `backstube` (Agent). */
  as: Record<'spw' | 'bob' | 'backstube', ResolvedContext>;
  /** Legt ein Issue an und liefert seine ID. */
  create(who: keyof V1Backlog['as'], op: Omit<OpOf, 'op'>): Promise<string>;
  /** Eine Antwort wie `backe issue decide` auf Version 1: Kommentar, `decision.chosen`, `done`. */
  answer(
    who: keyof V1Backlog['as'],
    id: string,
    input: { choice?: string; own?: string; reason?: string },
  ): Promise<void>;
  write(who: keyof V1Backlog['as'], op: Operation): Promise<void>;
};

type OpOf = Extract<Operation, { op: 'issue.create' }>;

/** Frischer Backlog, auf Version 1 zurückgesetzt, mit den Users `bob` und `backstube`. */
export async function v1Backlog(opts: { remote?: boolean } = {}): Promise<V1Backlog> {
  const b = await testBacklog(opts.remote === true ? { remote: true } : {});
  const spw = await b.context();
  const write = async (ctx: ResolvedContext, op: Operation) => {
    await executeWrite(ctx, { kind: 'op', op });
  };
  const config = await readFile(join(b.root, BACKLOG_CONFIG), 'utf8');
  await executeWrite(spw, {
    kind: 'manual',
    subject: 'format 1',
    changes: [{ path: BACKLOG_CONFIG, content: config.replace(/"version": \d+/, '"version": 1') }],
  });
  const bob = await testKey('bob');
  const backstube = await testKey('backstube');
  await write(spw, { op: 'user.add', handle: 'bob', name: 'Bob', kind: 'human', keys: [bob.line] });
  await write(spw, {
    op: 'user.add',
    handle: 'backstube',
    name: 'Backstube',
    kind: 'agent',
    operator: 'spw',
    keys: [backstube.line],
  });
  await setIdentity(b.homes, b.name, 'bob', bob.priv);
  await setIdentity(b.homes, b.name, 'backstube', backstube.priv);
  const as = {
    spw,
    bob: await b.context({ as: 'bob' }),
    backstube: await b.context({ as: 'backstube' }),
  };
  return {
    b,
    as,
    write: (who, op) => write(as[who], op),
    async create(who, fields) {
      const r = await executeWrite(as[who], { kind: 'op', op: { op: 'issue.create', ...fields } });
      return (r.recorded[0] as OpOf).id as string;
    },
    async answer(who, id, input) {
      const { choice, ...rest } = input;
      await decideIssue(as[who], id, choice === undefined ? rest : { ...rest, choice: [choice] });
    },
  };
}

const PROPS = { kind: 'decision', 'decision.options': OPTIONS, 'decision.recommended': 'b' };

/**
 * Jede Variante aus rueckfragen.md §2.11.6 als Issue in `v`: umstellbare in allen States, mit
 * Optionen aus Properties oder Body, Eskalation und Frage der Backstube, Antworten mit Key, Text und
 * Liste, dazu die nicht umstellbaren Fälle und eine gewöhnliche Aufgabe.
 */
export async function v1Variants(v: V1Backlog) {
  const move = (id: string, from: string, to: string, extra: object = {}) =>
    v.write('spw', { op: 'issue.move', id, from, to, ...extra } as Operation);
  const task = await v.create('spw', { title: 'Aufgabe', state: 'todo' });
  const options = await v.create('spw', { title: 'Optionen', state: 'todo', props: PROPS });
  const body = await v.create('bob', {
    title: 'Nur Body',
    state: 'in_progress',
    body: 'Was tun?\n\n1. **Flach** — Export bleibt flach.\n2. **Tief** — verschachtelt.\n',
    props: { kind: 'question' },
  });
  const escalation = await v.create('backstube', {
    title: 'Issue x is not making progress',
    state: 'todo',
    props: { kind: 'decision' },
  });
  const asked = await v.create('backstube', {
    title: 'Frage des Workers',
    state: 'todo',
    props: { ...PROPS, kind: 'question', 'backstube.asked_by': task },
  });
  const blocked = await v.create('spw', { title: 'Blockiert', state: 'todo', props: PROPS });
  await move(blocked, 'todo', 'blocked', { blocked_by: [task] });
  const held = await v.create('spw', { title: 'Zurückgestellt', state: 'todo', props: PROPS });
  await move(held, 'todo', 'on_hold');
  const doneKey = await v.create('spw', { title: 'Mit Key', state: 'todo', props: PROPS });
  await v.answer('bob', doneKey, { choice: 'b', reason: 'Der Report braucht beides.' });
  const doneOwn = await v.create('spw', { title: 'Eigene Antwort', state: 'todo', props: PROPS });
  await v.answer('spw', doneOwn, { own: 'Erst nach dem Release' });
  const multi = await v.create('spw', {
    title: 'Mehrfach',
    state: 'todo',
    props: { ...PROPS, 'decision.multi': true },
  });
  // Eine Liste schreibt auf Version 1 nur ein Batch von Hand: Kommentar, Wahl, done.
  await executeWrite(v.as.bob, {
    kind: 'batch',
    ops: [
      { op: 'comment.add', id: multi, body: 'Answer: a, b\n\nBeides.' },
      { op: 'issue.edit', id: multi, props: { 'decision.chosen': { from: null, to: ['b', 'a'] } } },
      { op: 'issue.move', id: multi, from: 'todo', to: 'done' },
    ],
  });
  const noChosen = await v.create('spw', { title: 'Ohne Wahl', state: 'todo', props: PROPS });
  await move(noChosen, 'todo', 'done');
  const rejected = await v.create('spw', {
    title: 'Verworfen',
    state: 'todo',
    props: { ...PROPS, 'decision.chosen': 'a' },
  });
  await move(rejected, 'todo', 'rejected', { reason: 'Frage ungültig' });
  // Nach der Antwort von bob ändert spw die Wahl: Sie gehört nicht mehr bob.
  const edited = await v.create('spw', {
    title: 'Nachträglich geändert',
    state: 'todo',
    props: PROPS,
  });
  await v.answer('bob', edited, { choice: 'a' });
  await v.write('spw', {
    op: 'issue.edit',
    id: edited,
    props: { 'decision.chosen': { from: 'a', to: 'b' } },
  });
  const parent = await v.create('spw', { title: 'Mit Kindern', state: 'todo', props: PROPS });
  await v.create('spw', { title: 'Kind', state: 'todo', parent });
  const noOptions = await v.create('spw', {
    title: 'Ohne Optionen',
    state: 'todo',
    props: { kind: 'decision' },
  });
  return {
    task,
    options,
    body,
    escalation,
    asked,
    blocked,
    held,
    doneKey,
    doneOwn,
    multi,
    noChosen,
    parent,
    noOptions,
    rejected,
    edited,
  };
}
