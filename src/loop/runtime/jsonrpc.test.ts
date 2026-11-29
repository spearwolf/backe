import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { RpcError, RpcPeer } from './jsonrpc.ts';

/** Zwei verschaltete Peers: was A schreibt, liest B und umgekehrt. */
function pair() {
  const aToB = new PassThrough();
  const bToA = new PassThrough();
  return { a: new RpcPeer(bToA, aToB), b: new RpcPeer(aToB, bToA) };
}

/** Ein Peer gegen eine rohe Gegenseite: `input` speist ihn, `nextLine` wartet auf seine nächste Zeile. */
function raw() {
  const input = new PassThrough();
  const output = new PassThrough();
  const chunks: string[] = [];
  output.on('data', (c: Buffer) => chunks.push(c.toString()));
  const peer = new RpcPeer(input, output);
  const nextLine = () =>
    new Promise<string>((resolve) => {
      const check = () => {
        const text = chunks.join('');
        const i = text.indexOf('\n');
        if (i >= 0) {
          output.off('data', check);
          resolve(text.slice(0, i));
        }
      };
      output.on('data', check);
      check();
    });
  return { peer, input, output, chunks, nextLine };
}

describe('RpcPeer', () => {
  it('korreliert überlappende Requests über die id, auch bei umgekehrter Antwortreihenfolge', async () => {
    const { input, output, peer, chunks } = raw();
    const first = peer.request('echo', 'eins');
    const second = peer.request('echo', 'zwei');
    const sent = chunks
      .join('')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { id: number });
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: sent[1]?.id, result: 'zwei' })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: sent[0]?.id, result: 'eins' })}\n`);
    expect(await second).toBe('zwei');
    expect(await first).toBe('eins');
    expect(sent[0]?.id).not.toBe(sent[1]?.id);
    output.end();
  });

  it('wandelt eine Fehlerantwort in einen RpcError mit code und data', async () => {
    const { a, b } = pair();
    b.onRequest('boom', async () => {
      throw new RpcError(-32001, 'kaputt', { x: 1 });
    });
    const err = (await a.request('boom', {}).catch((e: unknown) => e)) as RpcError;
    expect(err).toBeInstanceOf(RpcError);
    expect(err.message).toBe('kaputt');
    expect(err.code).toBe(-32001);
    expect(err.data).toEqual({ x: 1 });
  });

  it('liefert das Ergebnis des Handlers an den Anfragenden', async () => {
    const { a, b } = pair();
    b.onRequest('add', async (p) => (p as { x: number }).x + 1);
    expect(await a.request<number>('add', { x: 1 })).toBe(2);
  });

  it('antwortet auf einen Request ohne Handler mit -32601', async () => {
    const { input, nextLine } = raw();
    input.write('{"jsonrpc":"2.0","id":7,"method":"nix","params":{}}\n');
    expect(JSON.parse(await nextLine())).toMatchObject({
      jsonrpc: '2.0',
      id: 7,
      error: { code: -32601 },
    });
  });

  it('antwortet mit -32603 und der Meldung, wenn der Handler wirft', async () => {
    const { peer, input, nextLine } = raw();
    peer.onRequest('f', async () => {
      throw new Error('Handler kaputt');
    });
    input.write('{"jsonrpc":"2.0","id":1,"method":"f"}\n');
    expect(JSON.parse(await nextLine())).toMatchObject({
      id: 1,
      error: { code: -32603, message: 'Handler kaputt' },
    });
  });

  it('antwortet mit -32603 auch dann, wenn der Handler keinen Error wirft', async () => {
    const { peer, input, nextLine } = raw();
    peer.onRequest('f', async () => {
      throw 'nur Text';
    });
    input.write('{"jsonrpc":"2.0","id":1,"method":"f"}\n');
    expect(JSON.parse(await nextLine())).toMatchObject({
      error: { code: -32603, message: 'nur Text' },
    });
  });

  it('ruft Notification-Handler auf und ignoriert Notifications ohne Handler', async () => {
    const { a, b } = pair();
    const got = new Promise<unknown>((resolve) => b.onNotification('ping', resolve));
    a.notify('unbekannt', {});
    a.notify('ping', { n: 1 });
    expect(await got).toEqual({ n: 1 });
  });

  it('verwirft Zeilen ohne gültiges JSON, ohne den Peer zu schließen', async () => {
    const { peer, input, nextLine } = raw();
    peer.onRequest('f', async () => 'ok');
    input.write('das ist kein json\n');
    input.write('{"jsonrpc":"2.0","id":1,"method":"f"}\n');
    expect(JSON.parse(await nextLine())).toMatchObject({ id: 1, result: 'ok' });
  });

  it('ignoriert Antworten ohne wartenden Request sowie Nicht-Objekte', async () => {
    const { peer, input, nextLine } = raw();
    peer.onRequest('f', async () => 'ok');
    input.write('{"jsonrpc":"2.0","id":99,"result":1}\n');
    input.write('42\n');
    input.write('null\n');
    input.write('{"jsonrpc":"2.0","id":1,"method":"f"}\n');
    expect(JSON.parse(await nextLine())).toMatchObject({ id: 1, result: 'ok' });
  });

  it('schreibt jede Nachricht als genau eine Zeile mit einem abschließenden Newline', () => {
    const { peer, chunks } = raw();
    void peer.request('m', { text: 'a\nb' }).catch(() => undefined);
    peer.notify('n', { text: 'c\nd' });
    const text = chunks.join('');
    const lines = text.split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[2]).toBe('');
    expect(JSON.parse(lines[0] as string)).toMatchObject({ jsonrpc: '2.0', method: 'm' });
    expect(JSON.parse(lines[1] as string)).toEqual({
      jsonrpc: '2.0',
      method: 'n',
      params: { text: 'c\nd' },
    });
  });

  it('erfüllt closed bei EOF und lässt offene Requests mit -32000 scheitern', async () => {
    const { peer, input } = raw();
    const pending = peer.request('m', {});
    input.end();
    await peer.closed;
    const err = (await pending.catch((e: unknown) => e)) as RpcError;
    expect(err).toBeInstanceOf(RpcError);
    expect(err.code).toBe(-32000);
    expect(err.message).toBe('connection closed');
  });

  it('weist Requests nach dem Schließen ab und wirft beim Schreiben auf ein beendetes Ende nicht', async () => {
    const { peer, input, output } = raw();
    input.end();
    await peer.closed;
    output.end();
    expect(() => peer.notify('n', {})).not.toThrow();
    await expect(peer.request('m', {})).rejects.toMatchObject({ code: -32000 });
  });

  it('schluckt Schreibfehler eines zerstörten Outputs', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const peer = new RpcPeer(input, output);
    output.destroy();
    expect(() => peer.notify('n', {})).not.toThrow();
    input.end();
    await peer.closed;
  });
});
