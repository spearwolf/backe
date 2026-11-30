/**
 * Die Runtimes der Backstube für die CLI (`backstube.md §2.11.2`, §2.14): Der ACP-Code bleibt im
 * Loop-Chunk, `cli/` lädt diese Fabrik wie den Rest per `await import()`.
 */
import type { Env, Homes } from '../context/paths.ts';
import { BackeError } from '../core/errors.ts';
import { openSnapshot } from '../services/read.ts';
import { type LoopConfig, readLoopConfig } from './config.ts';
import { type EngineInput, roleContexts } from './engine.ts';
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
};

/** Die Abhängigkeiten der `acp`-Runtime aus Host-Config und Arbeitskopien der Rollen. */
export function acpDeps(input: LoopRuntimesInput): AcpDeps {
  const as = roleContexts(input.homes, input.env, input.backlog);
  return {
    harness(name) {
      const h = input.cfg.harnesses[name];
      if (h === undefined) throw new BackeError('validation', m.unknownHarness(name));
      return { command: h.command, mode: h.mode, sessionMeta: h.session_meta };
    },
    async phaseStatus(spec: SpawnSpec): Promise<PhaseStatus | undefined> {
      try {
        // Frisch gelesen: Der Worker hat den Status gerade erst in seine Arbeitskopie geschrieben.
        const { snapshot } = await openSnapshot(await as(spec.slot));
        const issue = snapshot.issues.get(spec.issue)?.data;
        return issue === undefined ? undefined : backstubeView(issue).status;
      } catch {
        return undefined;
      }
    },
    report: input.report,
    logs: loopPaths(input.homes, input.backlog).logs,
  };
}

/**
 * Nur `acp` wird gebaut, und nur, wenn ein Harness es nutzt; `remote-control` fehlt bis Modul 5.
 */
export function loopRuntimes(input: LoopRuntimesInput): Runtimes {
  const usesAcp = Object.values(input.cfg.harnesses).some((h) => h.runtime === 'acp');
  return usesAcp ? { acp: new AcpRuntime(acpDeps(input)) } : {};
}

/**
 * Runtimes samt `onEngine` für `startEngine`/`startOrder`/`runService`: liest die Config selbst
 * (fehlt sie, bleibt es bei keiner Runtime; die Engine meldet dann `noConfig`) und bindet den
 * `report` der Runtimes nach dem Start an `engine.runtimeEvent`. Ereignisse davor werden
 * verworfen; eine Runtime meldet erst nach einem `spawn`, und der kommt nach dem Start.
 */
export async function engineRuntimes(
  input: Omit<LoopRuntimesInput, 'cfg' | 'report'>,
): Promise<Pick<EngineInput, 'runtimes' | 'onEngine'>> {
  const cfg = await readLoopConfig(loopPaths(input.homes, input.backlog).config);
  let sink: (e: RuntimeEvent) => void = () => {};
  const runtimes = cfg === undefined ? {} : loopRuntimes({ ...input, cfg, report: (e) => sink(e) });
  return {
    runtimes,
    onEngine(engine) {
      sink = (e) => engine.runtimeEvent(e);
    },
  };
}
