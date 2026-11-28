import { setLocale } from '../i18n/locale.ts';
import { spawnEnv, startPrompt } from './prompt.ts';

const EXPECTED =
  'Backstube worker. Issue `bk-1`, workflow `direct`, phase `build`. Skills for this phase: `a`, `b`. Load the skill `backstube-worker`.';

test.each(['en', 'de'] as const)('startPrompt ist fest englisch, Locale %s', (locale) => {
  setLocale(locale);
  try {
    expect(
      startPrompt({ issue: 'bk-1', workflow: 'direct', phase: 'build', skills: ['a', 'b'] }),
    ).toBe(EXPECTED);
  } finally {
    setLocale('de');
  }
});

test('startPrompt ohne Skills schreibt none', () => {
  expect(startPrompt({ issue: 'bk-1', workflow: 'w', phase: 'p', skills: [] })).toBe(
    'Backstube worker. Issue `bk-1`, workflow `w`, phase `p`. Skills for this phase: none. Load the skill `backstube-worker`.',
  );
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
