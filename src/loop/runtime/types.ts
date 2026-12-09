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
  /**
   * Die Session darf Rückfragen stellen: `initialize` meldet `elicitation.form`, und
   * `AskUserQuestion` kommt als Elicitation (`rueckfragen.md §2.2`). Nie für die Triage.
   */
  elicitation?: true;
  /**
   * Nimmt die geparkte Session `session` wieder auf und schickt statt `prompt` den
   * Fortsetzungs-Prompt; scheitert das, startet die Phase frisch mit `prompt` (`rueckfragen.md §2.5`).
   */
  resume?: { session: string; prompt: string };
};

/** Ereignis einer Runtime für das Journal; `payload` trägt englische Keys. */
export type RuntimeEvent = {
  run: string;
  kind: 'session' | 'permission' | 'turn' | 'follow_up' | 'turn_end' | 'elicitation';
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
  /** Hat die Session eine offene, angenommene Rückfrage (`rueckfragen.md §2.4`)? */
  asking(handle: string): boolean;
  /** Beantwortet die offene Rückfrage mit `accept`; `false`, wenn keine offen ist. */
  answer(handle: string, content: AskAnswer): boolean;
  /**
   * Parkt die Session (`rueckfragen.md §2.5`): zieht eine offene Rückfrage per `session/cancel`
   * zurück, ohne sie zu beantworten, und beendet die Gruppe, sobald der Turn endet, spätestens nach
   * der Frist bis zum `SIGKILL`. Nie ein Folge-Prompt, nie ein `turn_end` als Fehlschlag.
   */
  park(handle: string): Promise<void>;
  /**
   * Wartet ab, bis jede beendete Session ihre Gruppe ganz verloren hat, längstens die Frist bis
   * zum `SIGKILL`; `stop` der Engine ruft es nach dem Beenden der Sessions.
   */
  drain?(): Promise<void>;
}

export type Runtimes = Partial<Record<'acp' | 'remote-control', HarnessRuntime>>;

/** Eine Frage eines `AskUserQuestion`-Formulars (`rueckfragen.md §2.2`). */
export type AskQuestion = {
  /** Feldname im Formular, `question_<n>`. */
  field: string;
  header?: string;
  question: string;
  multi: boolean;
  options: { label: string; description?: string }[];
};

/** Eine Rückfrage des Workers: das Formular samt Kontext des Workers (`rueckfragen.md §2.3`). */
export type AskForm = { toolCallId: string; questions: AskQuestion[]; context: string };

/** Inhalt einer angenommenen Elicitation: Feldname auf Wahl (Titel oder Liste) bzw. Freitext. */
export type AskAnswer = Record<string, string | string[]>;

/** Warum die Backstube eine Elicitation ablehnt (`rueckfragen.md §2.2`). */
export type AskDecline = 'not_ask_user_question' | 'confirm' | 'invalid_form';
