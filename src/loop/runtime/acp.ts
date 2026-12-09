/**
 * Runtime `acp` der Worker (`backstube.md §2.11.2`): je Run ein Agent-Prozess in eigener
 * Prozessgruppe, ACP über stdio, Permission-Antworten nach der Allowlist, Rückfragen als Elicitation
 * (`rueckfragen.md §2.2`) und genau ein Folge-Prompt; geparkte Sessions nimmt sie per `session/resume`
 * bzw. `session/load` wieder auf (`rueckfragen.md §2.5`).
 * Beendet wird immer die ganze Gruppe, damit Test-Runner und Dev-Server des Agents mit verschwinden:
 * `SIGTERM`, nach der Frist `SIGKILL` (§2.9.4).
 */
import { type ChildProcessByStdio, execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, openSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { promisify } from 'node:util';
import pkg from '../../../package.json' with { type: 'json' };
import { lockHolderLive } from '../../context/lock.ts';
import { ASK_TOOL, CONTEXT_LIMIT, readAskForm, workerContext } from '../ask.ts';
import type { PhaseStatus } from '../issue-view.ts';
import { m } from './acp.messages.ts';
import { answer, decide, isRecord, viewOf } from './allow.ts';
import { RpcPeer } from './jsonrpc.ts';
import type {
  AskAnswer,
  AskDecline,
  AskForm,
  HarnessRuntime,
  RuntimeEvent,
  SpawnSpec,
} from './types.ts';

/** Der Folge-Prompt aus §2.11.2, wie der Start-Prompt fest englisch. */
export const FOLLOW_UP_PROMPT =
  'Finish the phase according to the backstube-worker contract, or report failed.';

/** Frist zwischen `SIGTERM` und `SIGKILL` (§2.9.4). */
export const GRACE_MS = 30_000;

/** Wie oft `drain` nachsieht, ob eine Gruppe vor dem Ende ihrer Frist leer ist. */
const DRAIN_CHECK_MS = 200;

/**
 * Env des Agent-Prozesses: die des Hosts ohne jede `BACKE_*`-Variable, darüber `spec.env`. Sonst
 * erbte die Session den Kontext der Shell, aus der die Engine lief (`BACKE_PROJECT`,
 * `BACKE_BACKLOG`, ein relatives `BACKE_HOME` …), und mit ihr `backe mcp`.
 */
export function agentEnv(
  host: Readonly<Record<string, string | undefined>>,
  own: Record<string, string>,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(host)) if (!key.startsWith('BACKE_')) env[key] = value;
  return { ...env, ...own };
}

/** Was die Runtime aus `harnesses.<name>` braucht. */
export type AcpHarness = { command: string[]; mode?: string; sessionMeta?: unknown };

/**
 * `_meta` einer Session samt der festen Sperrliste als PreToolUse-Hook für `Bash`
 * (`backstube.md §2.11.2`): `guard` kommt hinter die Hooks, die `session_meta` schon nennt, unter
 * `claudeCode.options.settings.hooks`, wo Claude Code sie liest (§3.32). `meta` bleibt unberührt.
 */
export function withGuard(meta: unknown, guard: string): Record<string, unknown> {
  const obj = (v: unknown): Record<string, unknown> => (isRecord(v) ? v : {});
  const root = obj(meta);
  const claude = obj(root.claudeCode);
  const options = obj(claude.options);
  const settings = obj(options.settings);
  const hooks = obj(settings.hooks);
  const pre = Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse : [];
  const entry = { matcher: 'Bash', hooks: [{ type: 'command', command: guard }] };
  return {
    ...root,
    claudeCode: {
      ...claude,
      options: {
        ...options,
        settings: { ...settings, hooks: { ...hooks, PreToolUse: [...pre, entry] } },
      },
    },
  };
}

export type AcpDeps = {
  harness(name: string): AcpHarness;
  /**
   * `backstube.status` des Issues nach einem Turn, `undefined` ohne Status. Lehnt ab, wenn sich
   * das Issue nicht lesen lässt; die Runtime meldet dann `turn_end` mit `status_unreadable`.
   */
  phaseStatus(spec: SpawnSpec): Promise<PhaseStatus | undefined>;
  /** Env der Engine, die der Agent-Prozess ohne `BACKE_*` erbt (`agentEnv`). */
  env: Readonly<Record<string, string | undefined>>;
  report(e: RuntimeEvent): void;
  /**
   * Schreibt die Fragen einer angenommenen Rückfrage (`rueckfragen.md §2.3`). Lehnt ab, wenn es
   * nicht schreiben kann; die Runtime antwortet dann `decline` und meldet `intake_failed`.
   */
  ask(spec: SpawnSpec, form: AskForm): Promise<void>;
  /** Verzeichnis für `<run>.log` mit dem stderr des Agents. */
  logs: string;
  graceMs?: number;
  now?: () => Date;
  /** Ausgabe von `ps -A -o pid=,pgid=,etime=`. */
  ps?: () => Promise<string>;
  /** Boot-Zeitpunkt in ms seit Epoch; Default wie in `lockHolderLive`. */
  bootTime?: number;
};

type Session = {
  handle: string;
  pgid: number;
  spec: SpawnSpec;
  child: ChildProcessByStdio<Writable, Readable, null>;
  exited: boolean;
  /** Die Runtime beendet die Session; ein Protokollfehler danach ist kein Fehlschlag mehr. */
  stopping: boolean;
  /** Die Gruppe war laut `ps` leer; ihre PGID wird nie wieder signalisiert (PID-Wiederverwendung). */
  gone: boolean;
  /** `drive` ist durch, samt `end`. */
  finished: boolean;
  /** Der Lauf von `drive`; `park` wartet auf ihn. */
  driven?: Promise<void>;
  peer: RpcPeer;
  /** ID der ACP-Session, sobald `session/new`, `session/resume` oder `session/load` durch ist. */
  sessionId?: string;
  /** `park` läuft: kein Prompt mehr, kein Fehlschlag. */
  parking: boolean;
  /** `session/load` läuft; sein Replay wertet `update` nicht aus (`rueckfragen.md §2.5`). */
  loading: boolean;
  /** Text der `agent_message_chunk`-Updates seit dem letzten Tool-Call, höchstens ein Zeichen über `CONTEXT_LIMIT`. */
  text: string;
  /** Kontext des Workers je gemeldetem `AskUserQuestion`-Tool-Call, bis dessen Elicitation kommt. */
  asks: Map<string, string>;
  /**
   * Die offene Elicitation; ihr Request-Handler wartet auf `resolve`, das nur `answer` ruft. `open`,
   * sobald `deps.ask` die Fragen geschrieben hat.
   */
  ask?: { open: boolean; resolve(result: unknown): void };
};

/**
 * Eine laufende Frist zwischen `SIGTERM` und `SIGKILL`; `finish` beendet sie vorzeitig, `there`
 * sagt, ob die Gruppe noch lebt.
 */
type Grace = { ended: Promise<void>; finish: () => void; there: () => Promise<boolean> };

type Option = { optionId: string; kind: string };

const isOption = (v: unknown): v is Option =>
  isRecord(v) && typeof v.optionId === 'string' && typeof v.kind === 'string';

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const execFileAsync = promisify(execFile);

async function psGroups(): Promise<string> {
  const { stdout } = await execFileAsync('ps', ['-A', '-o', 'pid=,pgid=,etime=']);
  return stdout;
}

/** Ein Prozess aus `ps`; `elapsedMs` fehlt, wenn `etime` nicht lesbar ist. */
type Proc = { pid: number; pgid: number; elapsedMs?: number };

/** `etime` von `ps` (`[[dd-]hh:]mm:ss`) in Millisekunden; sonst `undefined`. */
export function parseEtime(text: string): number | undefined {
  const match = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(text);
  if (!match) return undefined;
  const [days, hours, minutes, seconds] = [match[1], match[2], match[3], match[4]].map((v) =>
    Number(v ?? 0),
  ) as [number, number, number, number];
  return (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000;
}

/** Die Prozesse aus der Ausgabe von `ps -A -o pid=,pgid=,etime=`. */
function processesOf(text: string): Proc[] {
  const procs: Proc[] = [];
  for (const line of text.split('\n')) {
    const [pid, pgid, etime] = line.trim().split(/\s+/);
    const p = { pid: Number(pid), pgid: Number(pgid) };
    if (!Number.isInteger(p.pid) || !Number.isInteger(p.pgid) || line.trim() === '') continue;
    const elapsedMs = etime === undefined ? undefined : parseEtime(etime);
    procs.push(elapsedMs === undefined ? p : { ...p, elapsedMs });
  }
  return procs;
}

/** Die PGIDs aus der Ausgabe von `ps`. */
function groupsOf(text: string): Set<number> {
  return new Set(processesOf(text).map((p) => p.pgid));
}

/** Wie weit der Start des Gruppenführers laut `ps` von der Startzeit im Handle abweichen darf. */
const LEADER_TOLERANCE_MS = 10_000;

/**
 * Ist die Gruppe in `ps` noch die des Handles? Ohne Mitglieder nicht. Lebt der Gruppenführer
 * (`pid == pgid`), muss sein Start (`now − etime`) zur Startzeit im Handle passen, sonst trägt ein
 * späterer Prozess die wiederverwendete PID. Ist der Führer fort, aber die Gruppe hat noch
 * Mitglieder, ist es die ursprüngliche: Linux vergibt eine PID nicht neu, solange sie als PGID
 * in Gebrauch ist.
 */
function sameGroup(procs: Proc[], pgid: number, started: number, now: number): boolean {
  if (!procs.some((p) => p.pgid === pgid)) return false;
  const leader = procs.find((p) => p.pid === pgid);
  if (leader === undefined) return true;
  if (leader.pgid !== pgid || leader.elapsedMs === undefined) return false;
  return Math.abs(now - leader.elapsedMs - started) <= LEADER_TOLERANCE_MS;
}

/** `acp:<pgid>:<started_ms>`; PGID 0 und 1 träfen die eigene Gruppe bzw. jeden Prozess. */
function parseHandle(handle: string): { pgid: number; started: number } | undefined {
  const match = /^acp:(\d+):(\d+)$/.exec(handle);
  const pgid = Number(match?.[1]);
  return match && pgid > 1 ? { pgid, started: Number(match[2]) } : undefined;
}

/** Signal an die ganze Gruppe; eine leere oder fremde Gruppe (ESRCH, EPERM) ist kein Fehler. */
export function signal(pgid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(-pgid, sig);
  } catch {
    // Nichts mehr zu beenden, oder die Gruppe gehört nicht uns.
  }
}

/** Zustand des gewünschten Modus im Angebot von `session/new`: unter `modes` oder als Config-Option. */
function modeState(
  modes: unknown,
  configOptions: unknown,
  id: string,
): 'set' | 'active' | 'not_offered' {
  const offer = isRecord(modes) ? modes : {};
  if (
    Array.isArray(offer.availableModes) &&
    offer.availableModes.some((mode) => isRecord(mode) && mode.id === id)
  ) {
    return offer.currentModeId === id ? 'active' : 'set';
  }
  // OpenCode bietet seine Modi nur als Config-Option an; `session/set_mode` wirkt dort ebenso.
  const option = selectOffer(configOptions, 'mode');
  if (option === undefined || !option.values.includes(id)) return 'not_offered';
  return option.current === id ? 'active' : 'set';
}

/**
 * Die Config-Option einer Kategorie im Angebot von `session/new`, etwa `model` oder `mode` (ACP
 * Session Config Options), ihre Werte flach, auch aus Gruppen.
 */
function selectOffer(
  configOptions: unknown,
  category: string,
): { configId: string; current: unknown; values: string[] } | undefined {
  const option = (Array.isArray(configOptions) ? configOptions : []).find(
    (o) => isRecord(o) && o.category === category && o.type === 'select',
  );
  if (!isRecord(option) || typeof option.id !== 'string') return undefined;
  const flat = (Array.isArray(option.options) ? option.options : []).flatMap((o: unknown) =>
    isRecord(o) && Array.isArray(o.options) ? o.options : [o],
  );
  const values = flat.flatMap((o: unknown) =>
    isRecord(o) && typeof o.value === 'string' ? [o.value] : [],
  );
  return { configId: option.id, current: option.currentValue, values };
}

export class AcpRuntime implements HarnessRuntime {
  private readonly deps: AcpDeps;
  private readonly sessions = new Map<string, Session>();
  private readonly listeners = new Set<(handle: string) => void>();
  /** Gruppen, deren `SIGKILL`-Frist läuft. */
  private readonly grace = new Map<number, Grace>();

  constructor(deps: AcpDeps) {
    this.deps = deps;
  }

  /**
   * Startet den Agent-Prozess und liefert den Handle, sobald der Prozess läuft; Handshake und Turns
   * laufen danach in `drive`. Scheitert der Start selbst, wirft `spawn`.
   */
  async spawn(spec: SpawnSpec): Promise<string> {
    const harness = this.deps.harness(spec.harness);
    const [bin, ...args] = harness.command;
    if (bin === undefined) throw new Error(m.noCommand(spec.harness));
    await mkdir(this.deps.logs, { recursive: true });
    // Synchron geöffnet und geschlossen: Zwischen `spawn` und der Rückgabe des Handles darf kein
    // I/O-Schritt liegen, sonst könnte ein Prozessende vor dem Handle beim Aufrufer ankommen.
    const log = openSync(join(this.deps.logs, `${spec.run}.log`), 'a');
    let child: ChildProcessByStdio<Writable, Readable, null>;
    try {
      // Die Overloads von `spawn` kennen einen Dateideskriptor als stderr nicht; stdin und stdout
      // sind Pipes, stderr ist für den Elternprozess `null`.
      child = spawn(bin, args, {
        cwd: spec.cwd,
        env: agentEnv(this.deps.env, spec.env),
        detached: true,
        stdio: ['pipe', 'pipe', log],
      }) as ChildProcessByStdio<Writable, Readable, null>;
    } finally {
      closeSync(log);
    }
    const pid = child.pid;
    if (pid === undefined) {
      const [error] = await once(child, 'error');
      throw new Error(m.startFailed(spec.harness, bin, errorText(error)));
    }
    // Spätere Fehler (etwa ein Signal an einen toten Prozess) dürfen nicht als Event hochkommen.
    child.on('error', () => undefined);
    const handle = `acp:${pid}:${this.now().getTime()}`;
    const peer = new RpcPeer(child.stdout, child.stdin);
    const session: Session = {
      handle,
      pgid: pid,
      spec,
      child,
      exited: false,
      stopping: false,
      gone: false,
      finished: false,
      peer,
      parking: false,
      loading: false,
      text: '',
      asks: new Map(),
    };
    this.sessions.set(handle, session);
    child.once('exit', () => {
      session.exited = true;
      session.ask = undefined;
      // Der Agent ist von selbst gestorben: Seine Gruppe geht mit. Sonst hielte ein Nachfahre, der
      // stdout geerbt hat, die Leitung offen, und `drive` sähe nie ihr Ende. stdout wird hier nicht
      // zerstört: `exit` kann vor den letzten Zeilen des Agents kommen, die gingen dann verloren.
      if (!session.stopping) void this.stop(pid, () => this.groupThere(session), session);
      else this.endGraceIfGone(session);
      this.release(session);
      for (const listener of [...this.listeners]) {
        try {
          listener(handle);
        } catch {
          // Ein werfender Listener hält die übrigen nicht auf.
        }
      }
      this.prune(session);
    });
    // `session/update` liest die Runtime nur für den Kontext von Rückfragen: Lebenszeichen ist
    // allein `alive` (§2.11.2).
    peer.onRequest('session/request_permission', async (params) =>
      this.permission(session, params),
    );
    peer.onNotification('session/update', (params) => this.update(session, params));
    peer.onRequest('elicitation/create', (params) => this.elicit(session, params));
    session.driven = this.drive(session, harness);
    return handle;
  }

  /**
   * Eigener Handle: Prozess läuft. Fremder: nach dem Boot gestartet, und die Gruppe ist laut `ps`
   * noch die des Handles (`sameGroup`), nicht eine spätere mit wiederverwendeter PID.
   */
  async alive(handle: string): Promise<boolean> {
    const own = this.sessions.get(handle);
    if (own) return !own.exited;
    const parsed = parseHandle(handle);
    if (!parsed) return false;
    const procs = processesOf(await this.ps());
    const now = this.now().getTime();
    return lockHolderLive(
      { pid: parsed.pgid, time: parsed.started },
      {
        isAlive: (pgid) => sameGroup(procs, pgid, parsed.started, now),
        bootTime: this.deps.bootTime,
      },
    );
  }

  /** Beendet die Gruppe; ein fremder Handle nur, wenn `alive` ihn für lebend hält. */
  async kill(handle: string): Promise<void> {
    const own = this.sessions.get(handle);
    if (own) return this.end(own);
    const parsed = parseHandle(handle);
    if (!parsed) return;
    await this.stop(parsed.pgid, () => this.alive(handle));
  }

  link(_handle: string): string | undefined {
    return undefined;
  }

  asking(handle: string): boolean {
    return this.sessions.get(handle)?.ask?.open === true;
  }

  answer(handle: string, content: AskAnswer): boolean {
    const s = this.sessions.get(handle);
    const ask = s?.ask;
    if (s === undefined || ask === undefined || !ask.open) return false;
    s.ask = undefined;
    ask.resolve({ action: 'accept', content });
    return true;
  }

  /**
   * Parkt eine eigene Session (`rueckfragen.md §2.5`): Die offene Rückfrage fällt weg, ohne je
   * beantwortet zu werden; `session/cancel` lässt den Adapter sie zurückziehen und den Turn mit
   * `cancelled` beenden. Die Gruppe endet, sobald `drive` durch ist, spätestens nach `graceMs`. Ein
   * fremder Handle endet wie mit `kill`.
   */
  async park(handle: string): Promise<void> {
    const s = this.sessions.get(handle);
    if (s === undefined) return this.kill(handle);
    s.parking = true;
    s.ask = undefined;
    if (s.sessionId !== undefined) s.peer.notify('session/cancel', { sessionId: s.sessionId });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.deps.graceMs ?? GRACE_MS);
      timer.unref();
    });
    await Promise.race([s.driven, late]);
    clearTimeout(timer);
    if (!s.finished) await this.end(s);
  }

  async list(): Promise<string[]> {
    return [...this.sessions.values()].filter((s) => !s.exited).map((s) => s.handle);
  }

  onExit(listener: (handle: string) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Wartet die laufenden Fristen zwischen `SIGTERM` und `SIGKILL` ab, höchstens `graceMs`: Danach
   * ist jede beendete Gruppe leer oder hat `SIGKILL` bekommen. Die Timer der Fristen halten den
   * Prozess nicht am Leben; solange `drain` wartet, tut es ein Intervall, das alle
   * `DRAIN_CHECK_MS` nachsieht, ob eine Gruppe schon leer ist, und ihre Frist dann beendet. Sonst
   * leerte sich die Event-Loop mitten im Warten, und der Prozess endete vor dem `SIGKILL`.
   */
  async drain(): Promise<void> {
    const pending = [...this.grace.values()];
    if (pending.length === 0) return;
    const checking = new Set<Grace>();
    const check = setInterval(() => {
      for (const g of this.grace.values()) {
        if (checking.has(g)) continue;
        checking.add(g);
        void g
          .there()
          .then(
            (live) => {
              if (!live) g.finish();
            },
            () => undefined,
          )
          .finally(() => checking.delete(g));
      }
    }, DRAIN_CHECK_MS);
    try {
      await Promise.all(pending.map((g) => g.ended));
    } finally {
      clearInterval(check);
    }
  }

  private now(): Date {
    return (this.deps.now ?? (() => new Date()))();
  }

  private ps(): Promise<string> {
    return (this.deps.ps ?? psGroups)();
  }

  /** Das Journal darf eine Session nie abbrechen: Fehler des Reporters bleiben hier. */
  private report(e: RuntimeEvent): void {
    try {
      this.deps.report(e);
    } catch {
      // Ein verlorener Journal-Eintrag wiegt weniger als eine abgebrochene Session.
    }
  }

  private permission(s: Session, params: unknown) {
    const view = viewOf(params);
    const decision = decide(view, {
      allow: s.spec.allow,
      cwd: s.spec.cwd,
      addDirs: s.spec.addDirs,
      mode: s.spec.mode,
    });
    if (!decision.allow) {
      this.report({
        run: s.spec.run,
        kind: 'permission',
        status: 'skipped',
        payload: { view, reason: decision.reason },
      });
    }
    const options = isRecord(params) && Array.isArray(params.options) ? params.options : [];
    return answer(options.filter(isOption), decision.allow);
  }

  /**
   * Kontext für Rückfragen (`rueckfragen.md §2.3`): Text sammelt sich bis zum nächsten Tool-Call;
   * ist der ein `AskUserQuestion`, bleibt der Text bis zu dessen Elicitation an seiner ID.
   */
  private update(s: Session, params: unknown): void {
    if (s.loading) return;
    const update = isRecord(params) && isRecord(params.update) ? params.update : {};
    if (update.sessionUpdate === 'agent_message_chunk') {
      const content = isRecord(update.content) ? update.content : {};
      if (content.type === 'text' && typeof content.text === 'string') {
        s.text = (s.text + content.text).slice(-(CONTEXT_LIMIT + 1));
      }
    } else if (update.sessionUpdate === 'tool_call' && s.spec.elicitation) {
      const meta = isRecord(update._meta) ? update._meta.claudeCode : undefined;
      const name = isRecord(meta) ? meta.toolName : undefined;
      if (name === ASK_TOOL && typeof update.toolCallId === 'string') {
        s.asks.set(update.toolCallId, workerContext(s.text));
      }
      s.text = '';
    }
  }

  /**
   * Eine Elicitation des Agents (`rueckfragen.md §2.2`): Nur eine gültige `AskUserQuestion` einer
   * Session mit `spec.elicitation`, die nicht gerade endet, wird zur Rückfrage, und nur eine
   * zugleich. Ihre Antwort kommt erst mit `answer`; alles andere bekommt sofort `decline` und ein
   * Ereignis `elicitation`, dessen `message` wie jedes Journal fest englisch ist.
   */
  private async elicit(s: Session, params: unknown): Promise<unknown> {
    const id = isRecord(params) && typeof params.toolCallId === 'string' ? params.toolCallId : null;
    const context = id === null ? undefined : s.asks.get(id);
    if (id !== null) s.asks.delete(id);
    const decline = (declined: AskDecline | 'busy' | 'intake_failed', message?: string) => {
      this.report({
        run: s.spec.run,
        kind: 'elicitation',
        status: 'skipped',
        payload: { tool_call_id: id, declined, ...(message === undefined ? {} : { message }) },
      });
      return { action: 'decline' };
    };
    // Ohne Capability merkt sich `update` keinen Tool-Call; jede Elicitation ist dann unerwartet.
    if (!s.spec.elicitation) {
      return decline('intake_failed', 'session was started without elicitation');
    }
    const form = readAskForm(params, context === undefined ? undefined : ASK_TOOL);
    if ('decline' in form) return decline(form.decline);
    if (s.stopping || s.exited || s.parking) {
      return decline('intake_failed', 'session is ending');
    }
    if (s.ask !== undefined) return decline('busy');
    const ask: NonNullable<Session['ask']> = { open: false, resolve: () => undefined };
    const answered = new Promise<unknown>((resolve) => {
      ask.resolve = resolve;
    });
    s.ask = ask;
    try {
      await this.deps.ask(s.spec, { ...form, context: context ?? '' });
    } catch (error) {
      // Geparkt: Die Elicitation ist zurückgezogen und bekommt keine Antwort mehr, auch kein `decline`.
      if (s.parking) return answered;
      if (s.ask === ask) s.ask = undefined;
      return decline('intake_failed', errorText(error));
    }
    ask.open = true;
    return answered;
  }

  /** Der ganze Ablauf einer Session; lehnt nie ab und endet immer mit beendeter Gruppe. */
  private async drive(s: Session, harness: AcpHarness): Promise<void> {
    try {
      await this.converse(s, harness);
    } catch (error) {
      if (!s.stopping && !s.parking) {
        this.report({
          run: s.spec.run,
          kind: 'turn_end',
          status: 'failed',
          payload: { reason: 'error', message: errorText(error) },
        });
      }
    }
    await this.end(s);
    s.finished = true;
    this.prune(s);
  }

  /** Ein beendeter Handle, dessen `drive` durch ist, gilt danach als fremd (Boot-Regel und `ps`). */
  private prune(s: Session): void {
    if (s.exited && s.finished) this.sessions.delete(s.handle);
  }

  /**
   * Netz für Nachfahren außerhalb der Gruppe, die stdout geerbt haben: Ist die Leitung eine Frist
   * nach dem Prozessende noch offen, wird sie geschlossen, damit offene Anfragen scheitern und
   * `drive` endet.
   */
  private release(s: Session): void {
    const timer = setTimeout(() => {
      s.child.stdout.destroy();
      s.child.stdin.destroy();
    }, this.deps.graceMs ?? GRACE_MS);
    timer.unref();
    s.child.stdout.once('close', () => clearTimeout(timer));
  }

  /** Lebt die Gruppe einer eigenen Session? Einmal leer, bleibt sie für immer leer. */
  private async groupThere(s: Session): Promise<boolean> {
    if (s.gone) return false;
    if (!s.exited) return true;
    const live = groupsOf(await this.ps()).has(s.pgid);
    if (!live) s.gone = true;
    return live;
  }

  private async converse(s: Session, harness: AcpHarness): Promise<void> {
    const { spec, peer } = s;
    const init = await peer.request<{
      agentCapabilities?: {
        loadSession?: unknown;
        sessionCapabilities?: { additionalDirectories?: unknown; resume?: unknown };
      };
    }>('initialize', {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        ...(spec.elicitation ? { elicitation: { form: {} } } : {}),
      },
      clientInfo: { name: 'backe', version: pkg.version },
    });
    const caps = init.agentCapabilities;
    const dirs = caps?.sessionCapabilities?.additionalDirectories !== undefined;
    const meta =
      spec.guard === undefined ? harness.sessionMeta : withGuard(harness.sessionMeta, spec.guard);
    const setup = {
      cwd: spec.cwd,
      mcpServers: spec.mcpServers.map((server) => ({
        name: server.name,
        command: server.command[0],
        args: server.command.slice(1),
        env: Object.entries(server.env).map(([name, value]) => ({ name, value })),
      })),
      ...(dirs ? { additionalDirectories: spec.addDirs } : {}),
      ...(meta === undefined ? {} : { _meta: meta }),
    };
    type Opened = { sessionId: string; modes?: unknown; configOptions?: unknown };
    // Wiederaufnahme mit denselben Angaben wie `session/new`; scheitert sie, startet die Phase
    // frisch, und das Ereignis `session` nennt den Grund (`rueckfragen.md §2.5`).
    let opened: Opened | undefined;
    let first = spec.prompt;
    let resumed:
      | 'resumed'
      | 'loaded'
      | { fallback: 'not_supported' | 'error'; message?: string }
      | undefined;
    if (spec.resume !== undefined) {
      const method =
        caps?.sessionCapabilities?.resume !== undefined
          ? 'session/resume'
          : caps?.loadSession === true
            ? 'session/load'
            : undefined;
      if (method === undefined) {
        resumed = { fallback: 'not_supported' };
      } else {
        s.loading = method === 'session/load';
        try {
          const sessionId = spec.resume.session;
          opened = {
            ...(await peer.request<Omit<Opened, 'sessionId'>>(method, { sessionId, ...setup })),
            sessionId,
          };
          resumed = method === 'session/resume' ? 'resumed' : 'loaded';
          first = spec.resume.prompt;
        } catch (error) {
          resumed = { fallback: 'error', message: errorText(error) };
        } finally {
          s.loading = false;
        }
      }
    }
    const created = opened ?? (await peer.request<Opened>('session/new', setup));
    const { sessionId } = created;
    s.sessionId = sessionId;
    const modeId = spec.permissionMode ?? harness.mode;
    const mode =
      modeId === undefined
        ? undefined
        : { id: modeId, state: modeState(created.modes, created.configOptions, modeId) };
    if (mode?.state === 'set') {
      await peer.request('session/set_mode', { sessionId, modeId: mode.id });
    }
    // Ohne das Modell der Phase kein Prompt: Still auf dem Default zu laufen, verfehlte die Phase.
    let model: { id: string; state: 'set' | 'active' } | undefined;
    if (spec.model !== undefined) {
      const offer = selectOffer(created.configOptions, 'model');
      if (offer === undefined || !offer.values.includes(spec.model)) {
        throw new Error(m.modelNotOffered(spec.model, offer?.values ?? []));
      }
      model = { id: spec.model, state: offer.current === spec.model ? 'active' : 'set' };
      if (model.state === 'set') {
        await peer.request('session/set_config_option', {
          sessionId,
          configId: offer.configId,
          value: spec.model,
        });
      }
    }
    this.report({
      run: spec.run,
      kind: 'session',
      status: 'succeeded',
      payload: {
        handle: s.handle,
        session_id: sessionId,
        ...(mode ? { mode } : {}),
        ...(model ? { model } : {}),
        additional_directories:
          spec.addDirs.length === 0 ? 'none' : dirs ? 'passed' : 'not_supported',
        ...(resumed === undefined ? {} : { resume: resumed }),
      },
    });
    const prompt = (text: string) =>
      peer.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
    // Eine geparkte Session bekommt keinen Prompt mehr; ihr Turn endet ohne Bewertung.
    if (s.parking) return;
    await prompt(first);
    // Ein abgeschlossener Turn zeigt, dass der Harness arbeitet (`backstube.md §2.6.5`, Bremse).
    if (!s.parking) this.report({ run: spec.run, kind: 'turn', status: 'succeeded', payload: {} });
    // Erst den Status lesen, dann `parking` prüfen: `park` kann landen, während er gelesen wird.
    if ((await this.status(spec)) !== 'running' || s.parking) return;
    this.report({
      run: spec.run,
      kind: 'follow_up',
      status: 'succeeded',
      payload: { status: 'running' },
    });
    await prompt(FOLLOW_UP_PROMPT);
    if ((await this.status(spec)) === 'running' && !s.parking) {
      this.report({
        run: spec.run,
        kind: 'turn_end',
        status: 'failed',
        payload: { reason: 'still_running' },
      });
    }
  }

  /**
   * `backstube.status` nach einem Turn. Lässt sich das Issue nicht lesen, meldet es `turn_end`
   * mit `status_unreadable` und liefert `unreadable`: Die Session endet dann wie nach einem
   * Abschluss, Regel 2.2 bzw. 2.3 im nächsten Tick entscheiden über den Run.
   */
  private async status(spec: SpawnSpec): Promise<PhaseStatus | 'unreadable' | undefined> {
    try {
      return await this.deps.phaseStatus(spec);
    } catch (error) {
      this.report({
        run: spec.run,
        kind: 'turn_end',
        status: 'failed',
        payload: { reason: 'status_unreadable', message: errorText(error) },
      });
      return 'unreadable';
    }
  }

  /**
   * Beendet eine eigene Session: stdin zu, dann die Gruppe. Ist der Agent schon tot, zählt nur,
   * ob seine Gruppe laut `ps` noch Mitglieder hat. Lehnt nie ab.
   */
  private async end(s: Session): Promise<void> {
    s.stopping = true;
    s.child.stdin.end();
    await this.stop(s.pgid, () => this.groupThere(s), s);
  }

  /** Ist die Gruppe einer beendeten eigenen Session leer, endet ihre laufende Frist sofort. */
  private endGraceIfGone(s: Session): void {
    const pending = this.grace.get(s.pgid);
    if (pending === undefined || !s.exited) return;
    void this.groupThere(s).then(
      (live) => {
        if (!live) pending.finish();
      },
      () => undefined,
    );
  }

  /**
   * `SIGTERM` an die Gruppe, nach der Frist `SIGKILL`, beides nur, solange `there` die Gruppe für
   * lebend hält; scheitert die Prüfung, wird nicht signalisiert. Der Timer hält den Prozess nicht
   * am Leben; wer vor dem Ende die Frist abwarten will, ruft `drain` (so `stop` der Engine), das ihn
   * so lange am Leben hält. Endet
   * der Prozess trotzdem vorher, bleibt die Gruppe über den gespeicherten Handle erreichbar:
   * `alive` und `kill` als fremder Handle beenden sie später (Reaper, Regel 2.8).
   */
  private async stop(pgid: number, there: () => Promise<boolean>, own?: Session): Promise<void> {
    if (!(await there().catch(() => false))) return;
    signal(pgid, 'SIGTERM');
    if (this.grace.has(pgid)) return;
    let done: () => void = () => {};
    const ended = new Promise<void>((resolve) => {
      done = resolve;
    });
    const finish = () => {
      clearTimeout(timer);
      if (this.grace.get(pgid)?.ended === ended) this.grace.delete(pgid);
      done();
    };
    const timer = setTimeout(() => {
      void there()
        .then(
          (yes) => {
            if (yes) signal(pgid, 'SIGKILL');
          },
          () => undefined,
        )
        .finally(finish);
    }, this.deps.graceMs ?? GRACE_MS);
    timer.unref();
    this.grace.set(pgid, { ended, finish, there });
    // Endete der Agent schon zwischen Prüfung und Signal, kommt kein `exit` mehr, das nachsieht.
    if (own !== undefined) this.endGraceIfGone(own);
  }
}
