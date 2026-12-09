import type { ResolvedContext } from '../../src/context/resolve.ts';
import type {
  AskAnswer,
  AskForm,
  HarnessRuntime,
  SpawnSpec,
} from '../../src/loop/runtime/types.ts';

/** Rückfragen einer Runtime, die keine kennt: zum Einmischen in Test-Literale vom Typ `HarnessRuntime`. */
export const askless: Pick<HarnessRuntime, 'asking' | 'answer' | 'park'> = {
  asking: () => false,
  answer: () => false,
  park: async () => {},
};

/**
 * Was eine Fake-Session tut: als Slot schreiben und enden, ohne Write sterben, bis `kill` leben
 * oder fragen. `ask` reicht das Formular an `onAsk` und lebt danach bis `kill` oder `park`; die
 * Rückfrage ist offen, bis `answer` sie annimmt. Danach macht die Session mit `then` weiter, etwa
 * `finish` für eine Phase, die nach der Antwort endet; ohne `then` lebt sie weiter wie `hang`.
 */
export type FakeStep =
  | { kind: 'finish'; write(ctx: ResolvedContext, spec: SpawnSpec): Promise<void> }
  | { kind: 'crash' }
  | { kind: 'hang' }
  | { kind: 'ask'; form: Omit<AskForm, 'toolCallId'>; then?: FakeStep };

/**
 * Fake-Runtime für Engine-Tests: kein Prozess, keine Zeit. `finish` schreibt über den Kontext des
 * Slots ins Backlog und beendet den Handle; `settle()` wartet auf alle laufenden Writes.
 */
export class FakeRuntime implements HarnessRuntime {
  readonly spawned: SpawnSpec[] = [];
  readonly killed: string[] = [];
  /** Was `park` beendet hat, in Reihenfolge. */
  readonly parked: string[] = [];
  /** Fehler aus `finish`-Writes; der Handle ist dann trotzdem tot. */
  readonly errors: unknown[] = [];
  /** Was `kill` und `drain` sahen, in Reihenfolge: `kill:<handle>` bzw. `drain`. */
  readonly calls: string[] = [];
  /** Handles mit offener Rückfrage; der Test füllt die Menge, `answer` leert sie. */
  readonly asked = new Set<string>();
  /** Was `answer` angenommen hat, in Reihenfolge. */
  readonly answered: { handle: string; content: AskAnswer }[] = [];
  /** Was `onAsk` abgelehnt hat, in Reihenfolge; die Rückfrage ist dann zu wie nach `decline`. */
  readonly declined: unknown[] = [];
  /** Senke der Rückfragen wie `AcpDeps.ask`, etwa `engine.askQuestions`; ohne sie bleibt die Frage zu. */
  onAsk?: (spec: SpawnSpec, form: AskForm) => Promise<void>;
  private readonly live = new Set<string>();
  private readonly listeners = new Set<(handle: string) => void>();
  private readonly crashed: string[] = [];
  private readonly pending = new Set<Promise<void>>();
  /** Was eine fragende Session nach der Antwort tut (`ask.then`), je Handle. */
  private readonly continuations = new Map<string, { spec: SpawnSpec; step: FakeStep }>();
  private counter = 0;

  private readonly script: (spec: SpawnSpec) => FakeStep;
  private readonly as: (role: string) => Promise<ResolvedContext>;

  constructor(
    script: (spec: SpawnSpec) => FakeStep,
    as: (role: string) => Promise<ResolvedContext>,
  ) {
    this.script = script;
    this.as = as;
  }

  async spawn(spec: SpawnSpec): Promise<string> {
    this.counter += 1;
    const handle = `fake-${this.counter}`;
    this.spawned.push(spec);
    this.live.add(handle);
    this.run(handle, spec, this.script(spec));
    return handle;
  }

  private run(handle: string, spec: SpawnSpec, step: FakeStep): void {
    if (step.kind === 'crash') {
      // Ein Prozessende kann nie vor dem Rückgabewert von `spawn` ankommen: der Handle lebt, bis
      // `settle()` das Ende zustellt. Kein Timer, damit Fake Timers nichts blockieren.
      this.crashed.push(handle);
    } else if (step.kind === 'finish') {
      const job = this.finish(handle, spec, step).finally(() => this.pending.delete(job));
      this.pending.add(job);
    } else if (step.kind === 'ask') {
      if (step.then !== undefined) this.continuations.set(handle, { spec, step: step.then });
      const job = this.ask(handle, spec, step.form).finally(() => this.pending.delete(job));
      this.pending.add(job);
    }
  }

  private async finish(
    handle: string,
    spec: SpawnSpec,
    step: Extract<FakeStep, { kind: 'finish' }>,
  ): Promise<void> {
    try {
      await step.write(await this.as(spec.slot), spec);
    } catch (error) {
      this.errors.push(error);
    }
    this.exit(handle);
  }

  private async ask(
    handle: string,
    spec: SpawnSpec,
    form: Omit<AskForm, 'toolCallId'>,
  ): Promise<void> {
    if (this.onAsk === undefined) return;
    try {
      await this.onAsk(spec, { toolCallId: `ask-${handle}`, ...form });
    } catch (error) {
      this.declined.push(error);
      return;
    }
    if (this.live.has(handle)) this.asked.add(handle);
  }

  private exit(handle: string): void {
    if (!this.live.delete(handle)) return;
    this.asked.delete(handle);
    this.continuations.delete(handle);
    for (const listener of [...this.listeners]) listener(handle);
  }

  /** Wartet, bis alle gestarteten `finish`-Writes durch sind (auch solche, die dabei neu entstehen). */
  async settle(): Promise<void> {
    while (this.crashed.length > 0 || this.pending.size > 0) {
      for (const handle of this.crashed.splice(0)) this.exit(handle);
      await Promise.all([...this.pending]);
    }
  }

  async alive(handle: string): Promise<boolean> {
    return this.live.has(handle);
  }

  async kill(handle: string): Promise<void> {
    if (!this.live.has(handle)) return;
    this.killed.push(handle);
    this.calls.push(`kill:${handle}`);
    this.exit(handle);
  }

  /** Beendet den Handle wie `kill`, merkt ihn aber unter `parked`. */
  async park(handle: string): Promise<void> {
    if (!this.live.has(handle)) return;
    this.parked.push(handle);
    this.exit(handle);
  }

  async drain(): Promise<void> {
    this.calls.push('drain');
  }

  link(_handle: string): string | undefined {
    return undefined;
  }

  asking(handle: string): boolean {
    return this.asked.has(handle);
  }

  answer(handle: string, content: AskAnswer): boolean {
    if (!this.asked.delete(handle)) return false;
    this.answered.push({ handle, content });
    const next = this.continuations.get(handle);
    this.continuations.delete(handle);
    if (next !== undefined) this.run(handle, next.spec, next.step);
    return true;
  }

  async list(): Promise<string[]> {
    return [...this.live];
  }

  onExit(listener: (handle: string) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}
