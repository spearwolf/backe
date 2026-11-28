/**
 * Die einzige Tür aus `cli/` in `src/loop/` zur Laufzeit (`backstube.md §2.14`): `loop.ts` lädt
 * sie per `await import()`, damit `node:sqlite` in einem eigenen Chunk landet und `backe issue …`
 * es nie lädt.
 */
export type { Action, RuleId } from './actions.ts';
export { type DataVersionProbe, openDataVersionProbe } from './db/probe.ts';
export {
  type Engine,
  type EngineInput,
  type PlanResult,
  planOnce,
  startEngine,
  type TickResult,
} from './engine.ts';
export { type LoopPaths, loopPaths } from './paths.ts';
export { type SetPausedInput, setPaused } from './pause.ts';
export {
  type JournalEvent,
  type LoopState,
  readJournalPage,
  readJournalSince,
  readLoopInstance,
  readLoopState,
} from './read-model.ts';
