import { spawnEnv, startPrompt } from './prompt.ts';

test('startPrompt nennt Issue, Workflow, Phase, Skills und den Worker-Skill', () => {
  const p = startPrompt({ issue: 'bk-1', workflow: 'direct', phase: 'build', skills: ['a', 'b'] });
  expect(p).toBe(
    'Worker der Backstube. Issue `bk-1`, Workflow `direct`, Phase `build`. Skills dieser Phase: `a, b`. Lade den Skill `backstube-worker`.',
  );
});

test('startPrompt ohne Skills setzt einen Strich', () => {
  expect(startPrompt({ issue: 'bk-1', workflow: 'w', phase: 'p', skills: [] })).toContain('`-`');
});

test('spawnEnv setzt Identität und Loop-Variablen', () => {
  expect(spawnEnv({ slot: 'bs-w1', issue: 'bk-1', phase: 'build' })).toEqual({
    BACKE_USER: 'bs-w1',
    BACKE_LOOP: '1',
    BACKE_LOOP_ISSUE: 'bk-1',
    BACKE_LOOP_PHASE: 'build',
    BACKE_LOOP_SLOT: 'bs-w1',
  });
});
