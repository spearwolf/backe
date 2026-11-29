/** Alles, was die CLI von außen braucht; in Tests ersetzbar, in `main.ts` an den Prozess gebunden. */
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import type { Env } from '../context/paths.ts';

export type CliIo = {
  /** Argumente nach `backe`, ohne `node` und Skriptpfad. */
  argv: string[];
  env: Env;
  cwd: string;
  stdout(s: string): void;
  /** Rohe Bytes nach stdout (Anhänge). */
  stdoutBytes(b: Uint8Array): void;
  stderr(s: string): void;
  readStdin(): Promise<string>;
  /** Ist stdout ein Terminal? Entscheidet über Farben. */
  isTTY: boolean;
  /** Ist stdin ein Terminal? Nur dann darf `VISUAL`/`EDITOR` einen Editor starten. */
  stdinIsTTY: boolean;
  /** Startet `command` über die Shell mit `file` als `$1`, erbt die Ein- und Ausgabe; liefert den Exit-Code. */
  runEditor(command: string, file: string): Promise<number>;
  /**
   * Fragt auf stderr und liest eine Zeile von stdin, getrimmt; am Ende der Eingabe `''`. Mit
   * `abortOnEnd` wirft das Ende der Eingabe (Ctrl-D, Ctrl-C im Terminal) stattdessen einen
   * `AbortError`: Eine Frage, deren leere Antwort etwas bedeutet, nimmt den Abbruch nicht als
   * Antwort.
   */
  prompt(question: string, opts?: PromptOptions): Promise<string>;
};

export type PromptOptions = { abortOnEnd?: boolean };

/** Der Fehler eines abgebrochenen Prompts; `run` beendet die CLI damit wie Ctrl-C. */
export const promptAborted = (): DOMException => new DOMException('Prompt aborted', 'AbortError');

/**
 * `prompt` über `input` und `output`. Im Rohmodus eines Terminals schließt Ctrl-C die Zeile ohne
 * eigenen `SIGINT`-Listener, wie das Ende der Eingabe; beides erkennt das `close`-Event, denn die
 * offene Frage bleibt dabei unerfüllt.
 */
export function promptOn(
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
): CliIo['prompt'] {
  return async (question, opts = {}) => {
    const rl = createInterface({ input, output });
    const closed = new Promise<undefined>((resolve) => rl.once('close', () => resolve(undefined)));
    try {
      const answer = await Promise.race([rl.question(question), closed]);
      if (answer !== undefined) return answer.trim();
      if (opts.abortOnEnd === true) throw promptAborted();
      return '';
    } finally {
      rl.close();
    }
  };
}

async function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function nodeIo(): CliIo {
  return {
    argv: process.argv.slice(2),
    env: process.env,
    cwd: process.cwd(),
    stdout: (s) => {
      process.stdout.write(s);
    },
    stdoutBytes: (b) => {
      process.stdout.write(b);
    },
    stderr: (s) => {
      process.stderr.write(s);
    },
    readStdin: () => readAll(process.stdin),
    isTTY: process.stdout.isTTY === true,
    stdinIsTTY: process.stdin.isTTY === true,
    runEditor: (command, file) =>
      new Promise((resolve, reject) => {
        const child = spawn('sh', ['-c', `${command} "$1"`, 'backe-editor', file], {
          stdio: 'inherit',
        });
        child.on('error', reject);
        // Ein Signal-Ende hat keinen Exit-Code; es zählt als Fehlschlag.
        child.on('close', (code) => resolve(code ?? 1));
      }),
    prompt: promptOn(process.stdin, process.stderr),
  };
}
