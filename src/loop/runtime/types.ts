/** Schnittstelle zwischen Backstube und Harness-Runtime (`backstube.md §2.11`). */

export type McpServerSpec = { name: string; command: string[]; env: Record<string, string> };

/** Arbeitsverzeichnis einer Session (`backstube.md §2.5.3`), wie im Start-Prompt. */
export type SessionMode = 'worktree' | 'repo' | 'scratch';

/** Alles, was eine Runtime zum Starten einer Worker-Session braucht. */
export type SpawnSpec = {
  run: string;
  issue: string;
  phase: string;
  slot: string;
  harness: string;
  /** Modell der Phase (`backstube.md §2.5.1`); ohne es läuft das Default-Modell des Harness. */
  model?: string;
  prompt: string;
  cwd: string;
  /** Im Modus `repo` arbeitet die Session im Clone des Menschen; die Allowlist sperrt dort mehr. */
  mode: SessionMode;
  addDirs: string[];
  env: Record<string, string>;
  mcpServers: McpServerSpec[];
  /** Permission-Allowlist dieses Starts im Format aus `backstube.md §2.11.2`. */
  allow: string[];
  /**
   * Shell-Kommando der festen Sperrliste (`backe loop guard`), das die Session als PreToolUse-Hook
   * vor jedem Shell-Aufruf fragt; gesetzt für Harnesses im Modus `auto` (`backstube.md §2.11.2`).
   */
  guard?: string;
  /**
   * Permission-Modus dieser Session statt des `mode` ihres Harness: Die Triage läuft nie im Modus
   * `auto` (`backstube.md §2.10.3`).
   */
  permissionMode?: string;
};

/** Ereignis einer Runtime für das Journal; `payload` trägt englische Keys. */
export type RuntimeEvent = {
  run: string;
  kind: 'session' | 'permission' | 'follow_up' | 'turn_end';
  status: 'succeeded' | 'skipped' | 'failed';
  payload: unknown;
};

export interface HarnessRuntime {
  /** Startet eine Session und liefert deren Handle. */
  spawn(spec: SpawnSpec): Promise<string>;
  alive(handle: string): Promise<boolean>;
  kill(handle: string): Promise<void>;
  /** Link, unter dem der Mensch die Session erreicht, falls die Runtime einen kennt. */
  link(handle: string): string | undefined;
  list(): Promise<string[]>;
  /** Meldet das Ende einer Session; der Rückgabewert meldet den Listener wieder ab. */
  onExit(listener: (handle: string) => void): () => void;
  /**
   * Wartet ab, bis jede beendete Session ihre Gruppe ganz verloren hat, längstens die Frist bis
   * zum `SIGKILL`; `stop` der Engine ruft es nach dem Beenden der Sessions.
   */
  drain?(): Promise<void>;
}

export type Runtimes = Partial<Record<'acp' | 'remote-control', HarnessRuntime>>;
