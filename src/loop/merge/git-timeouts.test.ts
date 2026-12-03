/**
 * Fristen der Netz-Aufrufe der Queue (`backstube.md §2.6.3`, Schritte 1 und 4): Ein Remote, der
 * nicht antwortet, hielte den Job sonst ewig auf `running`, den Semaphor belegt und `stop` im
 * Warten auf den Strang. Der Stub für `git push` bzw. `git fetch` antwortet nie; er bricht nur ab,
 * wenn der Aufruf eine Frist mitgibt, und zwar über den gefälschten `setTimeout`.
 */

import { bareRemoteRepo, revParse } from '../../../test/helpers/git.ts';
import { BackeError } from '../../core/errors.ts';
import { normalizeRepoUrl } from '../../core/url.ts';
import { git } from '../../git/exec.ts';
import { FETCH_TIMEOUT_MS, PUSH_TIMEOUT_MS } from '../../services/sync.ts';
import { resolveBase } from '../worktree.ts';
import { publish } from './git.ts';

vi.mock('../../git/exec.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../git/exec.ts')>();
  return { ...real, git: vi.fn(real.git) };
});

/** Lässt `subcommand` hängen; `seen` erfüllt sich mit seiner Frist, sobald er gerufen wird. */
async function hang(subcommand: string) {
  const real = (await vi.importActual<typeof import('../../git/exec.ts')>('../../git/exec.ts')).git;
  let called!: (timeoutMs: number | undefined) => void;
  const seen = new Promise<number | undefined>((resolve) => {
    called = resolve;
  });
  vi.mocked(git).mockImplementation((args, opts) => {
    if (args[0] !== subcommand) return real(args, opts);
    called(opts.timeoutMs);
    return new Promise((_, reject) => {
      if (opts.timeoutMs === undefined) return;
      setTimeout(
        () => reject(new BackeError('unexpected', `${subcommand} timed out`)),
        opts.timeoutMs,
      );
    });
  });
  return { seen };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.mocked(git).mockReset();
});

test('publish: der Push bekommt die Frist der Sync-Pushes und scheitert danach mit unexpected', async () => {
  const r = await bareRemoteRepo();
  const sha = await revParse(r.clone, 'main');
  const { seen } = await hang('push');

  const out = publish({
    clone: r.clone,
    base: { ref: 'refs/remotes/origin/main', remote: 'origin' },
    target: 'main',
    baseSha: sha,
    newSha: sha,
  }).catch((e: unknown) => e);

  expect(await seen).toBe(PUSH_TIMEOUT_MS);
  await vi.advanceTimersByTimeAsync(PUSH_TIMEOUT_MS);
  const err = await out;
  expect(err).toBeInstanceOf(BackeError);
  expect((err as BackeError).code).toBe('unexpected');
});

test('resolveBase: der Fetch bekommt die Frist der Sync-Fetches und scheitert danach mit unexpected', async () => {
  const r = await bareRemoteRepo();
  const { seen } = await hang('fetch');

  const out = resolveBase(r.clone, {
    canonical: normalizeRepoUrl(r.remote),
    defaultRef: 'main',
  }).catch((e: unknown) => e);

  expect(await seen).toBe(FETCH_TIMEOUT_MS);
  await vi.advanceTimersByTimeAsync(FETCH_TIMEOUT_MS);
  const err = await out;
  expect(err).toBeInstanceOf(BackeError);
  expect((err as BackeError).code).toBe('unexpected');
});
