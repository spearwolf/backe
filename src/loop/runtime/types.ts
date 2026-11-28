/** Schnittstelle zwischen Backstube und Harness-Runtime (`backstube.md §2.11`). */

export type McpServerSpec = { name: string; command: string[]; env: Record<string, string> };

/** Alles, was eine Runtime zum Starten einer Worker-Session braucht. */
export type SpawnSpec = {
  run: string;
  issue: string;
  phase: string;
  slot: string;
  harness: string;
  prompt: string;
  cwd: string;
  addDirs: string[];
  env: Record<string, string>;
  mcpServers: McpServerSpec[];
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
}

export type Runtimes = Partial<Record<'acp' | 'remote-control', HarnessRuntime>>;
