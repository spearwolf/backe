import { type LoopFixture, loopFixture } from '../../test/helpers/loop.ts';
import { invokeTool } from './catalog.ts';
import type { ToolDef } from './define.ts';
import { LOOP_TOOLS } from './loop.ts';
import { pendingStarts, runTool, type ToolEnv, writeQueue } from './run.ts';

let f: LoopFixture;

beforeEach(async () => {
  f = await loopFixture();
});
afterEach(() => {
  if (f.db.isOpen) f.db.close();
});

const loopTool = (name: string): ToolDef => LOOP_TOOLS.find((t) => t.name === name) as ToolDef;

test('the emergency brake does not wait behind a pending backlog write', async () => {
  const ctx = await f.b.context();
  const env: ToolEnv = {
    context: async () => ctx,
    allowDelete: false,
    surface: 'ui',
    queue: writeQueue(),
    pending: pendingStarts(),
  };
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  // Ein Backlog-Write, der hängt, bis die Pause durch ist: Stünde sie dahinter, käme keiner frei.
  const write = runTool(env, 'write', ctx, async () => {
    await gate;
    return { commit: null };
  });

  const paused = await invokeTool(loopTool('loop_pause'), env, {});
  expect(paused).toEqual({ paused: { all: true, repos: [] } });
  const resumed = await invokeTool(loopTool('loop_resume'), env, {});
  expect(resumed).toEqual({ paused: { all: false, repos: [] } });

  release();
  expect(await write).toEqual({ commit: null });
  await env.pending.settled();
});
