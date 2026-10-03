/**
 * *(M7, zip; spec §13.15 New project from a .zip, API steps 1–4)* The `.zip` upload: the raw `PUT` through XHR (progress,
 * `Content-Type: application/zip`, the gateway's refusals), and the whole follow — wait for `uploadUrl`, send, then
 * the unpacking — as the New project dialog runs it.
 */
import type { CloudOperation } from '../shared/cloudApi';
import { CloudApiError } from './api';
import { followZipUpload, UPLOAD_BROKE_OFF_TEXT, xhrUploadZip, type ZipUploadPhase } from './uploadZip';

/** A scripted XMLHttpRequest: records what is sent; the test drives progress and the answer. */
class FakeXhr {
  static last: FakeXhr | null = null;
  method = '';
  url = '';
  headers: Record<string, string> = {};
  body: unknown = undefined;
  status = 0;
  responseText = '';
  withCredentials = false;
  aborted = false;
  upload: { onprogress: ((e: { loaded: number; total: number; lengthComputable: boolean }) => void) | null } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  private resHeaders: Record<string, string> = {};
  constructor() {
    FakeXhr.last = this;
  }
  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }
  setRequestHeader(k: string, v: string) {
    this.headers[k.toLowerCase()] = v;
  }
  getResponseHeader(k: string) {
    return this.resHeaders[k.toLowerCase()] ?? null;
  }
  send(body: unknown) {
    this.body = body;
  }
  abort() {
    this.aborted = true;
    this.onabort?.();
  }
  progress(loaded: number, total: number) {
    this.upload.onprogress?.({ loaded, total, lengthComputable: true });
  }
  answer(status: number, body: unknown, headers: Record<string, string> = {}) {
    this.status = status;
    this.responseText = body === undefined ? '' : JSON.stringify(body);
    this.resHeaders = { 'content-type': 'application/json', ...headers };
    this.onload?.();
  }
}

const make = () => new FakeXhr() as unknown as XMLHttpRequest;
const op = (extra: Partial<CloudOperation> = {}): CloudOperation => ({ id: 'op7', kind: 'create', state: 'running', startedAt: '2026-10-02T12:00:00Z', source: 'upload', ...extra });

describe('xhrUploadZip', () => {
  it('PUTs the raw file with Content-Type application/zip and reports progress; 200 → the operation', async () => {
    const file = new Blob(['PK\u0003\u0004…'], { type: '' });
    const seen: [number, number][] = [];
    const p = xhrUploadZip('/_/api/operations/op7/upload', file, { makeXhr: make, onProgress: (l, t) => seen.push([l, t]) });
    const x = FakeXhr.last!;
    expect([x.method, x.url]).toEqual(['PUT', '/_/api/operations/op7/upload']);
    expect(x.headers['content-type']).toBe('application/zip');
    expect(x.headers.accept).toBe('application/json');
    expect(x.body).toBe(file);
    x.progress(42, 100);
    x.progress(100, 100);
    x.answer(200, { operation: op({ progress: 'Unpacking and checking a.zip…' }) });
    await expect(p).resolves.toMatchObject({ id: 'op7', progress: 'Unpacking and checking a.zip…' });
    expect(seen).toEqual([
      [42, 100],
      [100, 100],
    ]);
  });

  it("a refusal keeps the gateway's words, hint and code; a 401 is the session that ended", async () => {
    const signedOut = vi.fn();
    let p = xhrUploadZip('/u', new Blob(['x']), { makeXhr: make });
    FakeXhr.last!.answer(409, { error: 'this operation does not wait for an upload', code: 'not-waiting', hint: 'Start again.' });
    await expect(p).rejects.toMatchObject({ status: 409, message: 'this operation does not wait for an upload', code: 'not-waiting', hint: 'Start again.' });
    p = xhrUploadZip('/u', new Blob(['x']), { makeXhr: make, onSignedOut: signedOut });
    FakeXhr.last!.answer(401, { error: 'signed out' });
    await expect(p).rejects.toMatchObject({ status: 401, signedOut: true });
    expect(signedOut).toHaveBeenCalledTimes(1);
    p = xhrUploadZip('/u', new Blob(['x']), { makeXhr: make });
    FakeXhr.last!.answer(413, undefined);
    await expect(p).rejects.toMatchObject({ status: 413, message: 'halugraph answered 413' });
  });

  it('a network failure is status 0; an abort through the signal rejects as an AbortError', async () => {
    let p = xhrUploadZip('/u', new Blob(['x']), { makeXhr: make });
    FakeXhr.last!.onerror?.();
    await expect(p).rejects.toMatchObject({ status: 0, message: UPLOAD_BROKE_OFF_TEXT });
    const ctl = new AbortController();
    p = xhrUploadZip('/u', new Blob(['x']), { makeXhr: make, signal: ctl.signal });
    ctl.abort();
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
    expect(FakeXhr.last!.aborted).toBe(true);
  });
});

describe('followZipUpload (create → wait for uploadUrl → PUT → unpacking → the end)', () => {
  function fakeApi(script: CloudOperation[], put: (path: string, onProgress?: (l: number, t: number) => void) => Promise<CloudOperation | null>) {
    const polls: string[] = [];
    return {
      polls,
      api: {
        operation: vi.fn(async (id: string) => {
          polls.push(id);
          const next = script.shift();
          if (!next) throw new Error('no more answers');
          return next;
        }),
        uploadZip: vi.fn(async (path: string, _file: Blob, o: { onProgress?: (l: number, t: number) => void } = {}) => put(path, o.onProgress)),
      },
    };
  }
  const sleep = async () => {};

  it('the phases in order: starting (the gateway’s progress) → uploading with percent → unpacking → done', async () => {
    const phases: ZipUploadPhase[] = [];
    const { api } = fakeApi(
      [op({ progress: 'Starting your workspace…' }), op({ progress: 'Waiting for the upload…', uploadUrl: '/_/api/operations/op7/upload' }), op({ progress: 'Unpacking and checking a.zip…' }), op({ state: 'done', project: { slug: 'a' } as never, warnings: ['w1'] })],
      async (path, onProgress) => {
        expect(path).toBe('/_/api/operations/op7/upload');
        onProgress?.(21, 50);
        onProgress?.(50, 50);
        return op({ progress: 'Unpacking and checking a.zip…' });
      },
    );
    const end = await followZipUpload(api, op({ progress: 'Starting your workspace…' }), new Blob(['x']), { sleep, intervalMs: 1, onPhase: (p) => phases.push(p) });
    expect(end).toMatchObject({ state: 'done', warnings: ['w1'] });
    expect(phases.map((p) => (p.phase === 'uploading' ? `uploading ${p.percent}` : `${p.phase} ${p.progress ?? ''}`))).toEqual([
      'starting Starting your workspace…',
      'starting Waiting for the upload…',
      'uploading 0',
      'uploading 42',
      'uploading 100',
      'unpacking Unpacking and checking a.zip…',
    ]);
  });

  it('an operation that fails before it waits for the bytes (outdated) sends nothing', async () => {
    const { api } = fakeApi([op({ state: 'failed', error: { code: 'outdated', message: 'your workspace runs an older halugraph' } })], async () => {
      throw new Error('must not PUT');
    });
    const end = await followZipUpload(api, op(), new Blob(['x']), { sleep, intervalMs: 1 });
    expect(end.state).toBe('failed');
    expect(api.uploadZip).not.toHaveBeenCalled();
  });

  it('an uploadUrl other than this operation’s upload route is never used', async () => {
    const { api } = fakeApi([op({ uploadUrl: 'https://evil.example/upload' })], async () => {
      throw new Error('must not PUT');
    });
    await expect(followZipUpload(api, op(), new Blob(['x']), { sleep, intervalMs: 1 })).rejects.toThrow(/unexpected upload address/);
    expect(api.uploadZip).not.toHaveBeenCalled();
  });

  it('a refused PUT rejects with its error; a vanished operation (404) is a failure the dialog can show', async () => {
    const { api } = fakeApi([op({ uploadUrl: '/_/api/operations/op7/upload' })], async () => {
      throw new CloudApiError(400, 'the size does not match', undefined, 'bad-request');
    });
    await expect(followZipUpload(api, op(), new Blob(['x']), { sleep, intervalMs: 1 })).rejects.toMatchObject({ status: 400 });
    const gone = fakeApi([], async () => null);
    gone.api.operation.mockRejectedValueOnce(new CloudApiError(404, 'no such operation'));
    const end = await followZipUpload(gone.api, op(), new Blob(['x']), { sleep, intervalMs: 1 });
    expect(end).toMatchObject({ state: 'failed', error: { code: 'gone' } });
  });

  it('stops when the signal aborts (the dialog went away)', async () => {
    const ctl = new AbortController();
    const { api } = fakeApi([op(), op(), op()], async () => null);
    const p = followZipUpload(api, op(), new Blob(['x']), {
      intervalMs: 1,
      signal: ctl.signal,
      sleep: async () => {
        ctl.abort();
      },
    });
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
  });
});
