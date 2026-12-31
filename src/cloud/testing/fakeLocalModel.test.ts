/** The fake local model server (fakeLocalModel.ts): what the broker's tests rely on. */
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { contextError400, startFakeLocalModel, type FakeLocalModel } from './fakeLocalModel';

describe.skipIf(process.platform === 'win32')('the fake local model server (cloud mode is Linux-only (spec §13))', () => {
  let dir: string;
  let fake: FakeLocalModel;
  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-fake-local-'));
    fake = await startFakeLocalModel({ socket: path.join(dir, 'llm.sock') });
  });
  afterEach(async () => {
    await fake.close();
    await fsp.rm(dir, { recursive: true, force: true });
  });
  const call = (method: string, p: string, body?: object) =>
    new Promise<{ status: number; text: string; whole: boolean }>((resolve, reject) => {
      const req = http.request({ socketPath: fake.socket, method, path: p, agent: false }, (res) => {
        let text = '';
        res.on('data', (c: Buffer) => (text += c.toString('utf8')));
        res.on('error', () => undefined);
        res.on('close', () => resolve({ status: res.statusCode!, text, whole: res.complete }));
      });
      req.on('error', reject);
      req.end(body ? JSON.stringify(body) : undefined);
    });
  const chat = (over: object = {}) => call('POST', '/v1/chat/completions', { messages: [], ...over });

  it('/ready: ready, loading; gone after close()', async () => {
    expect(await call('GET', '/ready')).toMatchObject({ status: 200, text: '{"status":"ready","model":"test-35b"}' });
    fake.ready = 'loading';
    expect((await call('GET', '/ready')).status).toBe(503);
    expect(fake.readyRequests).toBe(2);
    await fake.close();
    await expect(call('GET', '/ready')).rejects.toThrow(/ENOENT/);
  });

  it('an answer, heartbeats, an error, a cut, a dropped connection; what was sent is recorded', async () => {
    fake.script([{ heartbeats: 2 }, contextError400(), { cutAfter: 1 }, { drop: true }]);
    const a = await chat();
    expect(a).toMatchObject({ status: 200, whole: true });
    expect(a.text).toBe(fake.requests[0].sent);
    expect(a.text.match(/^: ping$/gm)).toHaveLength(2);
    expect(a.text).toMatch(/data: \[DONE\]\n\n$/);
    expect(await chat()).toMatchObject({ status: 400 });
    expect((await chat()).whole).toBe(false);
    await expect(chat()).rejects.toThrow(/hang up|ECONNRESET/);
  });

  it('unframed: neither a length nor chunks, so HTTP takes a cut answer for a whole one', async () => {
    fake.script([{ unframed: true }, { unframed: true, cutAfter: 1 }]);
    expect((await chat()).text).toBe(fake.requests[0].sent);
    const cut = await chat();
    expect(cut.whole).toBe(true);
    expect(cut.text).not.toContain('[DONE]');
  });

  it('tool calls with their finish reason; respond decides by the body before the script', async () => {
    fake.script({ toolCalls: [{ id: 'c1', name: 'read', args: { filePath: '/x' } }] });
    fake.respond = (body) => (body.max_tokens === 7 ? { chunks: ['seven'] } : null);
    expect((await chat({ max_tokens: 7 })).text).toContain('seven');
    const events = (await chat()).text.split('\n\n').filter((e) => e.startsWith('data: {')).map((e) => JSON.parse(e.slice(6)).choices[0]);
    expect(events.map((c) => c?.finish_reason)).toEqual([null, null, 'tool_calls', undefined]);
    expect(events[1].delta.tool_calls).toEqual([{ index: 0, id: 'c1', type: 'function', function: { name: 'read', arguments: '{"filePath":"/x"}' } }]);
  });

  it('power: off is a computer that is off, on again it goes on with its script', async () => {
    fake.script({ chunks: ['still here'] });
    await fake.power(false);
    await expect(chat()).rejects.toThrow(/ENOENT|ECONNREFUSED/);
    await fake.power(true);
    expect((await chat()).text).toContain('still here');
  });

  it('a held answer goes on with release()', async () => {
    fake.script({ hold: true });
    const answer = chat();
    while (fake.running === 0 || !fake.requests[0].sent) await new Promise((r) => setTimeout(r, 5));
    expect(fake.requests[0].sent).not.toContain('[DONE]');
    await new Promise((r) => setTimeout(r, 5));
    fake.release();
    expect((await answer).text).toContain('[DONE]');
    expect(fake.maxRunning).toBe(1);
  });
});
