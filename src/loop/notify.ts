/**
 * Meldungen an den Menschen über ein Kommando nach `backstube.md §2.3.4`: Text auf stdin,
 * `BACKE_LOOP_EVENT`, `BACKE_LOOP_ISSUE` und `BACKE_LOOP_ORDER` als Env, eigene Prozessgruppe,
 * nach 10 s `SIGKILL` an die Gruppe. Jede Meldung steht im Journal; ein Fehler hält die Schleife
 * nie auf.
 */
import { spawn as nodeSpawn } from 'node:child_process';
import type { DatabaseSync } from 'node:sqlite';
import type { Env } from '../core/env.ts';
import type { RuleId } from './actions.ts';
import type { LoopConfig } from './config.ts';
import { journalEvent } from './journal.ts';

export type NotifyEvent = 'question' | 'escalated' | 'stalled' | 'stuck' | 'done';

export type Notice = {
  event: NotifyEvent;
  /** Regel der auslösenden Aktion; steht im Journal. */
  rule: RuleId;
  issue?: string;
  order?: number;
  text: string;
};

export type Notifier = (n: Notice) => Promise<void>;

/** Frist des Kommandos, danach geht `SIGKILL` an seine Prozessgruppe. */
export const NOTIFY_TIMEOUT_MS = 10_000;

export function createNotifier(i: {
  cfg: LoopConfig;
  db: DatabaseSync;
  env: Env;
  tick(): number;
  spawn?: typeof nodeSpawn;
  kill?: typeof process.kill;
  setTimeout?: typeof setTimeout;
}): Notifier {
  return (n) => {
    const { notify } = i.cfg;
    if (notify === undefined || (notify.events && !notify.events.includes(n.event))) {
      return Promise.resolve();
    }
    const [command, ...args] = notify.command as [string, ...string[]];
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(i.env)) {
      if (value !== undefined && !key.startsWith('BACKE_LOOP_')) env[key] = value;
    }
    env.BACKE_LOOP_EVENT = n.event;
    if (n.issue !== undefined) env.BACKE_LOOP_ISSUE = n.issue;
    if (n.order !== undefined) env.BACKE_LOOP_ORDER = String(n.order);

    const entry = {
      tick: i.tick(),
      action: 'notify',
      rule: n.rule,
      ...(n.issue === undefined ? {} : { issue_id: n.issue }),
      payload: { event: n.event },
    };
    const record = (outcome: { exit_code: number } | { error: string }) => {
      const failed = 'error' in outcome || outcome.exit_code !== 0;
      journalEvent(
        i.db,
        { ...entry, payload: { event: n.event, ...outcome } },
        failed ? 'failed' : 'succeeded',
      );
    };

    return new Promise<void>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (outcome: { exit_code: number } | { error: string }) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        record(outcome);
        resolve();
      };
      let child: ReturnType<typeof nodeSpawn>;
      try {
        child = (i.spawn ?? nodeSpawn)(command, args, {
          detached: true,
          stdio: ['pipe', 'ignore', 'ignore'],
          env,
        });
      } catch (error) {
        finish({ error: error instanceof Error ? error.message : String(error) });
        return;
      }
      child.on('error', (error) => finish({ error: error.message }));
      child.on('exit', (code, signal) =>
        finish(code === null ? { error: `signal ${signal}` } : { exit_code: code }),
      );
      // Ein Kommando, das stdin nicht liest, darf die Meldung nicht mit EPIPE kippen.
      child.stdin?.on('error', () => {});
      child.stdin?.end(n.text);
      timer = (i.setTimeout ?? setTimeout)(() => {
        try {
          (i.kill ?? process.kill)(-(child.pid as number), 'SIGKILL');
        } catch {
          // Die Gruppe ist schon weg.
        }
        finish({ error: 'timeout' });
      }, NOTIFY_TIMEOUT_MS);
    });
  };
}
