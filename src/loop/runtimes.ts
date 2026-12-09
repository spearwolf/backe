/**
 * Die Runtimes der Backstube für die CLI (`backstube.md §2.11.2`, §2.14): Der ACP-Code bleibt im
 * Loop-Chunk, `cli/` lädt diese Fabrik wie den Rest per `await import()`.
 */
import type { Env, Homes } from '../context/paths.ts';
import { BackeError } from '../core/errors.ts';
import { openSnapshot } from '../services/read.ts';
import type { LoopConfig } from './config.ts';
import { type Engine, type EngineInput, roleContexts } from './engine.ts';
import { backstubeView, type PhaseStatus } from './issue-view.ts';
import { loopPaths } from './paths.ts';
import { type AcpDeps, AcpRuntime } from './runtime/acp.ts';
import type { RuntimeEvent, Runtimes, SpawnSpec } from './runtime/types.ts';
import { m } from './runtimes.messages.ts';

export type LoopRuntimesInput = {
  homes: Homes;
  env: Env;
  backlog: string;
  cfg: LoopConfig;
  report: (e: RuntimeEvent) => void;
  /** Senke der Rückfragen (`rueckfragen.md §2.3`); lehnt sie ab, antwortet die Runtime `decline`. */
  ask: AcpDeps['ask'];
};

/** Die Abhängigkeiten der `acp`-Runtime aus Host-Config und den Kontexten der Rollen. */
export function acpDeps(input: LoopRuntimesInput): AcpDeps {
  const as = roleContexts(input.homes, input.env, input.backlog);
  return {
    harness(name) {
      const h = input.cfg.harnesses[name];
      if (h === undefined) throw new BackeError('validation', m.unknownHarness(name));
      return { command: h.command, mode: h.mode, sessionMeta: h.session_meta };
    },
    async phaseStatus(spec: SpawnSpec): Promise<PhaseStatus | undefined> {
      // Frisch gelesen: Der Worker hat den Status gerade erst in seine Arbeitskopie geschrieben.
      const { snapshot } = await openSnapshot(await as(spec.slot));
      const issue = snapshot.issues.get(spec.issue)?.data;
      if (issue === undefined) throw new BackeError('not_found', m.issueUnreadable(spec.issue));
      return backstubeView(issue).status;
    },
    env: input.env,
    report: input.report,
    ask: input.ask,
    logs: loopPaths(input.homes, input.backlog).logs,
  };
}

/**
 * Nur `acp` wird gebaut, und nur, wenn ein Harness es nutzt; `remote-control` fehlt bis zu den Rückfrage-Sessions (`backstube.md §4.2`).
 */
export function loopRuntimes(input: LoopRuntimesInput): Runtimes {
  const usesAcp = Object.values(input.cfg.harnesses).some((h) => h.runtime === 'acp');
  return usesAcp ? { acp: new AcpRuntime(acpDeps(input)) } : {};
}

/**
 * Runtimes samt `onEngine` für `startEngine`/`startOrder`/`runService`: Die Runtimes kommen als
 * Fabrik, die `startEngine` mit der Config ruft, mit der die Engine startet; so trägt auch der
 * erste `start` nach der Einrichtung seinen Harness. `onEngine` bindet `report` und `ask` der
 * Runtimes nach dem Start an `engine.runtimeEvent` bzw. `engine.askQuestions`. Ereignisse davor
 * werden verworfen, Rückfragen abgelehnt; eine Runtime meldet erst nach einem `spawn`, und der
 * kommt nach dem Start. `build` baut die Runtimes (Default `loopRuntimes`; Tests sehen so die Senken).
 */
export function engineRuntimes(
  input: Omit<LoopRuntimesInput, 'cfg' | 'report' | 'ask'>,
  build: (input: LoopRuntimesInput) => Runtimes = loopRuntimes,
): Pick<EngineInput, 'runtimes' | 'onEngine'> {
  let sink: Engine | undefined;
  return {
    runtimes: (cfg) =>
      build({
        ...input,
        cfg,
        report: (e) => sink?.runtimeEvent(e),
        ask: async (spec, form) => {
          if (sink === undefined) throw new BackeError('conflict', 'the loop is not started yet');
          await sink.askQuestions(spec, form);
        },
      }),
    onEngine(engine) {
      sink = engine;
    },
  };
}
