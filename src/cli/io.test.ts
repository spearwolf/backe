import { PassThrough } from 'node:stream';
import { isCliAbort, promptOn } from './io.ts';

/** Ein- und Ausgabe aus Streams; mit `tty` im Rohmodus wie ein Terminal, ohne eines zu brauchen. */
function streams(tty: boolean): { input: PassThrough; output: PassThrough } {
  const input = new PassThrough();
  const output = new PassThrough();
  if (tty) {
    Object.assign(input, { isTTY: true, setRawMode: () => input });
    Object.assign(output, { isTTY: true, columns: 80 });
  }
  return { input, output };
}

test('an answer comes back trimmed, with and without abortOnEnd', async () => {
  for (const opts of [undefined, { abortOnEnd: true }]) {
    const { input, output } = streams(false);
    const answer = promptOn(input, output)('q? ', opts);
    input.write('  pnpm test  \n');
    expect(await answer).toBe('pnpm test');
  }
});

test('the end of input is an empty answer, with abortOnEnd an AbortError', async () => {
  const plain = streams(false);
  const empty = promptOn(plain.input, plain.output)('q? ');
  plain.input.end();
  expect(await empty).toBe('');

  const strict = streams(false);
  const aborted = promptOn(strict.input, strict.output)('q? ', { abortOnEnd: true });
  strict.input.end();
  await expect(aborted).rejects.toMatchObject({ name: 'AbortError' });
});

test.each([
  ['Ctrl-C', '\x03'],
  ['Ctrl-D', '\x04'],
])('%s in a terminal is an AbortError with abortOnEnd', async (_name, key) => {
  const { input, output } = streams(true);
  const aborted = promptOn(input, output)('q? ', { abortOnEnd: true });
  input.write(key);
  await expect(aborted).rejects.toMatchObject({ name: 'AbortError' });
});

describe('a signal ends an open question', () => {
  test.each([
    ['without abortOnEnd', undefined],
    ['with abortOnEnd', true],
  ])('a fired signal rejects with the abort of the CLI, %s', async (_name, abortOnEnd) => {
    const { input, output } = streams(false);
    const ac = new AbortController();
    const answer = promptOn(input, output)('q? ', {
      signal: ac.signal,
      ...(abortOnEnd === undefined ? {} : { abortOnEnd }),
    });
    ac.abort();
    const error = await answer.catch((e: unknown) => e);
    expect(isCliAbort(error)).toBe(true);
    expect(error).toMatchObject({ name: 'AbortError' });
  });

  test('an aborted signal rejects before the question is asked', async () => {
    const { input, output } = streams(false);
    let written = '';
    output.on('data', (chunk: Buffer) => {
      written += chunk.toString();
    });
    const ac = new AbortController();
    ac.abort();
    const error = await promptOn(input, output)('q? ', { signal: ac.signal }).catch((e) => e);
    expect(isCliAbort(error)).toBe(true);
    expect(written).toBe('');
  });

  test('a signal that does not fire leaves the answer alone', async () => {
    const { input, output } = streams(false);
    const ac = new AbortController();
    const answer = promptOn(input, output)('q? ', { signal: ac.signal });
    input.write('yes\n');
    expect(await answer).toBe('yes');
  });

  test('only the prompt and the command signal abort the CLI; another AbortError does not', () => {
    expect(isCliAbort(new DOMException('fetch aborted', 'AbortError'))).toBe(false);
  });
});
