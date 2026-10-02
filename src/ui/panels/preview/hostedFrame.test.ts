/**
 * *(M7, spec §13.7 Preview access, The Preview frame)* The hosted Preview frame: `src` starts at the plain preview URL
 * and is held per `frameKey`; when the frame rests on the main site's `/_/preview-handoff` (a cross-site frame that
 * carried no session), the panel completes the hand-off once per frame mount and points the frame at the callback —
 * only on the frame's own preview origin.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, renderHook } from '@testing-library/react';
import type { CloudPreviewHandoffRequest, CloudPreviewHandoffResponse } from '../../../shared/cloudApi';
import type { HostedInfo } from '../../../shared/types';
import { PreviewHandoffError } from '../../cloud/client';
import { makeCompile, makeHosted, makeProject, makeServerState } from '../../test/fixtures';
import { HOSTED_FRAME_TEXT, handoffFromFrame, useHostedFrame, type FrameLike, type HostedFrameState } from './hostedFrame';
import { previewTarget } from './model';

const ID = 'abcdefghijklmnop';
const PREVIEW_ORIGIN = `https://${ID}.halugraph-preview.com`;
const PLAIN = `${PREVIEW_ORIGIN}/preview/latest/`;
/** A state hash: 43 base64url characters (SHA-256). */
const H = 'Zm9vYmFyYmF6cXV4cXV1eGNvcmdlZ3JhdWx0Z2Fy_-x';
const PAGE = window.location.origin;
const CALLBACK = `${PREVIEW_ORIGIN}/_/preview-auth?t=1.payload.mac&r=%2Fpreview%2Flatest%2F`;

/** The hand-off URL as the gateway builds it (URLSearchParams in). */
function handoffUrl(params: Record<string, string> | string = { id: ID, h: H, r: '/preview/latest/' }, origin = PAGE, path = '/_/preview-handoff'): string {
  const q = typeof params === 'string' ? params : new URLSearchParams(params).toString();
  return `${origin}${path}?${q}`;
}

/** A frame whose document is readable (same origin with the page) at `href`. */
const at = (href: string): FrameLike => ({ contentWindow: { location: { href } } });
/** A frame on another origin: reading its location throws, as in a browser. */
const crossOrigin = (): FrameLike => ({
  contentWindow: {
    location: {
      get href(): string {
        throw new DOMException('Blocked a frame with origin from accessing a cross-origin frame.', 'SecurityError');
      },
    },
  },
});

interface Deferred {
  req: CloudPreviewHandoffRequest;
  resolve: (v: CloudPreviewHandoffResponse) => void;
  reject: (e: unknown) => void;
}

/** A fake completion call: every call is recorded and stays pending until the test settles it. */
function fakeHandoff() {
  const calls: Deferred[] = [];
  const fn = vi.fn(
    (req: CloudPreviewHandoffRequest) =>
      new Promise<CloudPreviewHandoffResponse>((resolve, reject) => {
        calls.push({ req, resolve, reject });
      }),
  );
  return { fn, calls };
}

function renderFrame(initial: { url?: string; hosted?: boolean; frameKey?: string } = {}) {
  const handoff = fakeHandoff();
  const props = { url: initial.url ?? PLAIN, hosted: initial.hosted ?? true, frameKey: initial.frameKey ?? 'k1' };
  const view = renderHook((p: typeof props) => useHostedFrame(p.url, { hosted: p.hosted, frameKey: p.frameKey, handoff: handoff.fn }), { initialProps: props });
  const load = (frame: FrameLike) => act(() => view.result.current.onLoad(frame));
  const settle = async (fn: () => void) => {
    await act(async () => {
      fn();
      await Promise.resolve();
    });
  };
  return { ...view, handoff, load, settle, props };
}

describe('handoffFromFrame — the frame rests on the main site’s hand-off page', () => {
  it('reads id, h and r (r decoded exactly once, as URLSearchParams.get gives it)', () => {
    expect(handoffFromFrame(handoffUrl(), PREVIEW_ORIGIN)).toEqual({ id: ID, h: H, r: '/preview/latest/' });
    const r = '/preview/c1/?a=b&c=%2F%20x';
    expect(handoffFromFrame(handoffUrl({ id: ID, h: H, r }), PREVIEW_ORIGIN)).toEqual({ id: ID, h: H, r });
    // a Location-like object works as well as its href
    expect(handoffFromFrame({ href: handoffUrl() }, PREVIEW_ORIGIN)).toEqual({ id: ID, h: H, r: '/preview/latest/' });
    // the parameters in another order
    expect(handoffFromFrame(handoffUrl(`r=%2F&h=${H}&id=${ID}`), PREVIEW_ORIGIN)).toEqual({ id: ID, h: H, r: '/' });
  });

  it('only on the page’s own origin, at exactly /_/preview-handoff', () => {
    for (const href of [
      handoffUrl(undefined, PREVIEW_ORIGIN),
      handoffUrl(undefined, 'https://evil.example'),
      handoffUrl(undefined, PAGE, '/_/preview-handoff/'),
      handoffUrl(undefined, PAGE, '/_/preview-handoffx'),
      handoffUrl(undefined, PAGE, '/alice/_/preview-handoff'),
      handoffUrl(undefined, PAGE, '/_/preview-auth'),
      handoffUrl(undefined, PAGE, '/_/PREVIEW-HANDOFF'),
      'about:blank',
      'about:srcdoc',
      'javascript:alert(1)',
      'not a url',
      '',
    ]) {
      expect(handoffFromFrame(href, PREVIEW_ORIGIN), href).toBeNull();
    }
  });

  it('only for the frame’s own preview id (the first label of its preview origin)', () => {
    expect(handoffFromFrame(handoffUrl({ id: 'qrstuvwxyz234567', h: H, r: '/' }), PREVIEW_ORIGIN)).toBeNull();
    expect(handoffFromFrame(handoffUrl({ id: 'qrstuvwxyz234567', h: H, r: '/' }), 'https://qrstuvwxyz234567.halugraph-preview.com')).toEqual({ id: 'qrstuvwxyz234567', h: H, r: '/' });
    // a preview origin without a preview id in front, or not a URL at all
    for (const origin of ['https://halugraph-preview.com', 'https://localhost', 'not a url', '']) expect(handoffFromFrame(handoffUrl(), origin), origin).toBeNull();
  });

  it('refuses malformed and repeated parameters', () => {
    const bad: Array<Record<string, string> | string> = [
      { h: H, r: '/' },
      { id: ID, r: '/' },
      { id: ID, h: H },
      { id: 'ABCDEFGHIJKLMNOP', h: H, r: '/' },
      { id: 'abcdefghijklmno', h: H, r: '/' },
      { id: 'abcdefghijklmnop1', h: H, r: '/' },
      { id: ID, h: H.slice(1), r: '/' },
      { id: ID, h: `${H}A`, r: '/' },
      { id: ID, h: `${H.slice(1)}+`, r: '/' },
      { id: ID, h: `${H.slice(1)}=`, r: '/' },
      { id: ID, h: H, r: '' },
      { id: ID, h: H, r: 'preview/latest/' },
      { id: ID, h: H, r: 'https://evil.example/' },
      { id: ID, h: H, r: '//evil.example/' },
      `id=${ID}&id=${ID}&h=${H}&r=%2F`,
      `id=${ID}&h=${H}&h=${H}&r=%2F`,
      `id=${ID}&h=${H}&r=%2F&r=%2F`,
    ];
    for (const params of bad) expect(handoffFromFrame(handoffUrl(params), PREVIEW_ORIGIN), JSON.stringify(params)).toBeNull();
  });
});

describe('useHostedFrame — the first render', () => {
  it('src is the plain URL from the very first render (the sandbox and the allow origin are right before any hand-off)', () => {
    const seen: string[] = [];
    const handoff = fakeHandoff();
    renderHook(() => {
      const f = useHostedFrame(PLAIN, { hosted: true, frameKey: 'k1', handoff: handoff.fn });
      seen.push(f.src);
      return f;
    });
    expect(seen.length).toBeGreaterThan(0);
    expect(new Set(seen)).toEqual(new Set([PLAIN]));
  });

  it('starts as loading, with no call', () => {
    const { result, handoff } = renderFrame();
    expect(result.current.state).toBe('loading');
    expect(handoff.fn).not.toHaveBeenCalled();
  });

  it('local mode (no hosted): the plain URL, and never a call — not even when the frame rests on a hand-off-shaped URL', () => {
    const { result, handoff, load } = renderFrame({ hosted: false, url: 'http://127.0.0.1:4747/preview/latest/' });
    expect(result.current.src).toBe('http://127.0.0.1:4747/preview/latest/');
    load(at(handoffUrl(undefined, PAGE)));
    expect(result.current.state).toBe('loaded');
    load(at(handoffUrl(undefined, PAGE)));
    load(crossOrigin());
    expect(result.current.src).toBe('http://127.0.0.1:4747/preview/latest/');
    expect(result.current.state).toBe('loaded');
    expect(handoff.fn).not.toHaveBeenCalled();
  });

  it('local mode keeps a preview on the page’s own origin (a local server serves /preview/ on its own port)', () => {
    const { result } = renderFrame({ hosted: false, url: `${PAGE}/preview/latest/` });
    expect(result.current.src).toBe(`${PAGE}/preview/latest/`);
  });
});

describe('useHostedFrame — completion', () => {
  it('a cross-origin frame (the build, or a page of the preview host) → loaded, no call', () => {
    const { result, handoff, load } = renderFrame();
    load(crossOrigin());
    expect(result.current.state).toBe('loaded');
    expect(result.current.src).toBe(PLAIN);
    expect(handoff.fn).not.toHaveBeenCalled();
  });

  it('a frame without a window, or readable but not on the hand-off page → loaded, no call', () => {
    const { result, handoff, load } = renderFrame();
    load({ contentWindow: null });
    expect(result.current.state).toBe('loaded');
    load(at('about:blank'));
    load(at(`${PAGE}/alice/`));
    expect(result.current.state).toBe('loaded');
    expect(handoff.fn).not.toHaveBeenCalled();
  });

  it('the frame on the hand-off page → opening (not loaded), one call with {id, h, r}, then src = url; the build’s load → loaded', async () => {
    const { result, handoff, load, settle } = renderFrame();
    load(at(handoffUrl({ id: ID, h: H, r: '/preview/latest/?x=1' })));
    expect(result.current.state).toBe('opening');
    expect(result.current.src).toBe(PLAIN);
    expect(handoff.fn).toHaveBeenCalledTimes(1);
    expect(handoff.calls[0].req).toEqual({ id: ID, h: H, r: '/preview/latest/?x=1' });
    await settle(() => handoff.calls[0].resolve({ url: CALLBACK }));
    expect(result.current.src).toBe(CALLBACK);
    expect(result.current.state).toBe('opening');
    load(crossOrigin());
    expect(result.current.state).toBe('loaded');
    expect(result.current.src).toBe(CALLBACK);
    expect(handoff.fn).toHaveBeenCalledTimes(1);
  });

  it('a second rest on the hand-off page within the same frameKey → no second call: failed, the frame page stays', async () => {
    const { result, handoff, load, settle } = renderFrame();
    load(at(handoffUrl()));
    await settle(() => handoff.calls[0].resolve({ url: CALLBACK }));
    // the callback worked but the browser kept no cookie: the frame is back on the hand-off page
    load(at(handoffUrl()));
    expect(handoff.fn).toHaveBeenCalledTimes(1);
    expect(result.current.state).toBe('failed');
    expect(result.current.src).toBe(CALLBACK);
    load(at(handoffUrl()));
    expect(handoff.fn).toHaveBeenCalledTimes(1);
    expect(result.current.state).toBe('failed');
  });

  it('a second rest while the first completion is still running → no second call', async () => {
    const { result, handoff, load, settle } = renderFrame();
    load(at(handoffUrl()));
    load(at(handoffUrl()));
    expect(handoff.fn).toHaveBeenCalledTimes(1);
    await settle(() => handoff.calls[0].resolve({ url: CALLBACK }));
    expect(handoff.fn).toHaveBeenCalledTimes(1);
    // the answer of the one completion still applies to its own mount
    expect(result.current.src).toBe(CALLBACK);
  });

  it('a new frameKey → src is the plain URL again, loading, and one completion is allowed again', async () => {
    const { result, handoff, load, settle, rerender, props } = renderFrame();
    load(at(handoffUrl()));
    await settle(() => handoff.calls[0].resolve({ url: CALLBACK }));
    load(at(handoffUrl()));
    expect(result.current.state).toBe('failed');
    rerender({ ...props, frameKey: 'k2' });
    expect(result.current.src).toBe(PLAIN);
    expect(result.current.state).toBe('loading');
    load(at(handoffUrl()));
    expect(handoff.fn).toHaveBeenCalledTimes(2);
    expect(result.current.state).toBe('opening');
    // and back to the first key's text: still a fresh mount (keys of past mounts carry nothing over)
    rerender({ ...props, frameKey: 'k1' });
    expect(result.current.src).toBe(PLAIN);
    load(at(handoffUrl()));
    expect(handoff.fn).toHaveBeenCalledTimes(3);
  });

  it('an answer that arrives after the frameKey changed is dropped (it belongs to an unmounted frame)', async () => {
    const { result, handoff, load, settle, rerender, props } = renderFrame();
    load(at(handoffUrl()));
    rerender({ ...props, frameKey: 'k2' });
    await settle(() => handoff.calls[0].resolve({ url: CALLBACK }));
    expect(result.current.src).toBe(PLAIN);
    expect(result.current.state).toBe('loading');
  });
});

describe('useHostedFrame — where src points', () => {
  it('a re-render with the same frameKey never changes src (a running app is never reloaded)', async () => {
    const { result, handoff, load, settle, rerender, props } = renderFrame();
    rerender({ ...props, url: `${PREVIEW_ORIGIN}/preview/c9/` });
    expect(result.current.src).toBe(PLAIN);
    load(at(handoffUrl()));
    await settle(() => handoff.calls[0].resolve({ url: CALLBACK }));
    rerender({ ...props });
    rerender({ ...props, url: `${PREVIEW_ORIGIN}/preview/c9/` });
    expect(result.current.src).toBe(CALLBACK);
  });

  it('an answer not on the plain URL’s origin, at another path, not http(s), relative or with credentials is ignored (failed)', async () => {
    const bad = [
      `${PAGE}/_/preview-auth?t=x&r=%2F`,
      'https://evil.example/_/preview-auth?t=x&r=%2F',
      `https://qrstuvwxyz234567.halugraph-preview.com/_/preview-auth?t=x&r=%2F`,
      `http://${ID}.halugraph-preview.com/_/preview-auth?t=x&r=%2F`,
      `${PREVIEW_ORIGIN}:444/_/preview-auth?t=x&r=%2F`,
      `${PREVIEW_ORIGIN}/_/preview-denied?r=%2F`,
      `${PREVIEW_ORIGIN}/_/preview-authx?t=x`,
      `${PREVIEW_ORIGIN}/_/preview-auth/?t=x`,
      `${PREVIEW_ORIGIN}/preview/latest/`,
      `https://user:pw@${ID}.halugraph-preview.com/_/preview-auth?t=x&r=%2F`,
      '/_/preview-auth?t=x&r=%2F',
      'javascript:alert(1)//_/preview-auth',
      `data:text/html,<script>parent.x=1</script>`,
      '',
    ];
    for (const url of bad) {
      const { result, handoff, load, settle, unmount } = renderFrame();
      load(at(handoffUrl()));
      await settle(() => handoff.calls[0].resolve({ url }));
      expect(result.current.src, url).toBe(PLAIN);
      expect(result.current.state, url).toBe('failed');
      unmount();
    }
  });

  it('src is never on the page’s own origin: a hosted plain URL there is not framed at all', () => {
    const { result, handoff, load } = renderFrame({ url: `${PAGE}/alice/my-synth/preview/latest/` });
    expect(result.current.src).toBe('about:blank');
    expect(result.current.state).toBe('failed');
    load(at(handoffUrl(undefined, PAGE)));
    expect(handoff.fn).not.toHaveBeenCalled();
    expect(result.current.src).toBe('about:blank');
  });

  it('a plain URL that is not http(s) is not framed either (hosted)', () => {
    for (const url of ['javascript:alert(1)', 'data:text/html,x', 'not a url', '']) {
      const { result, unmount } = renderFrame({ url });
      expect(result.current.src, url).toBe('about:blank');
      unmount();
    }
  });
});

describe('useHostedFrame — refusals', () => {
  const cases: Array<[string, unknown, HostedFrameState]> = [
    ['401', new PreviewHandoffError(401, { error: 'signed out' }), 'signed-out'],
    ['404', new PreviewHandoffError(404, { error: 'not found', code: 'not-found' }), 'moved'],
    ['429', new PreviewHandoffError(429, { error: 'slow down', code: 'cloud-rate-limited' }), 'rate-limited'],
    ['403', new PreviewHandoffError(403, { error: 'refused' }), 'failed'],
    ['400', new PreviewHandoffError(400, { error: 'bad r' }), 'failed'],
    ['network', new PreviewHandoffError(0, { error: 'cannot reach halugraph' }), 'failed'],
    ['a plain Error', new Error('boom'), 'failed'],
    ['a string', 'boom', 'failed'],
  ];
  for (const [name, error, state] of cases) {
    it(`${name} → ${state}; the frame keeps its plain src (the frame page stays)`, async () => {
      const { result, handoff, load, settle } = renderFrame();
      load(at(handoffUrl()));
      await settle(() => handoff.calls[0].reject(error));
      expect(result.current.state).toBe(state);
      expect(result.current.src).toBe(PLAIN);
      // and no retry by itself; resting on the hand-off page again keeps what was said
      load(at(handoffUrl()));
      expect(handoff.fn).toHaveBeenCalledTimes(1);
      expect(result.current.state).toBe(state);
    });
  }

  it('the words of the states the panel shows (spec §13.7 The Preview frame)', () => {
    expect(HOSTED_FRAME_TEXT.opening).toBe('Opening the preview…');
    expect(HOSTED_FRAME_TEXT.moved).toBe('This preview’s address changed — reload the page');
    expect(HOSTED_FRAME_TEXT['rate-limited']).toBe('Too many preview sign-ins — wait a minute, then reload');
  });
});

describe('the workspace-local preview address is never used by the UI or the dashboard (spec §13.7 Inside the workspace)', () => {
  /** Spelled at runtime, so this file does not trip its own scan. */
  const FIELD = ['local', 'Preview', 'BaseUrl'].join('');
  const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');

  function sources(dir: string): string[] {
    const out: string[] = [];
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) out.push(...sources(p));
      else if (/\.(?:ts|tsx|js|jsx|mjs)$/.test(name)) out.push(p);
    }
    return out;
  }

  it('no source file in src/ui or src/dashboard names it', () => {
    const files = [...sources(join(REPO, 'src', 'ui')), ...sources(join(REPO, 'src', 'dashboard'))];
    expect(files.length).toBeGreaterThan(100);
    const naming = files.filter((f) => readFileSync(f, 'utf8').includes(FIELD)).map((f) => f.slice(REPO.length + 1));
    expect(naming).toEqual([]);
  });

  it('previewTarget ignores it: the frame, the URL bar and Copy use the public previewBaseUrl', () => {
    const hosted = { ...makeHosted(), [FIELD]: 'http://127.0.0.1:5555/preview/' } as HostedInfo;
    const server = makeServerState({
      project: makeProject({ previewBaseUrl: `${PREVIEW_ORIGIN}/preview/`, hosted }),
      compiles: [makeCompile('c1', { state: 'succeeded', previewUrl: '/preview/c1/', finishedAt: '2026-10-02T12:00:00.000Z' })],
    });
    expect(previewTarget(server, 'latest')?.url).toBe(PLAIN);
    expect(previewTarget(server, 'c1')?.url).toBe(`${PREVIEW_ORIGIN}/preview/c1/`);
  });
});
