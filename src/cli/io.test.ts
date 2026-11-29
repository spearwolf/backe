import { PassThrough } from 'node:stream';
import { promptOn } from './io.ts';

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
