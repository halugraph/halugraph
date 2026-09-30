/**
 * Test doubles for the attachment modules the canvas builds on (M3, spec §12). The UI actions module
 * (`state/attachments.ts`) talks to the server, so canvas tests always replace it at the module boundary:
 *
 * ```ts
 * vi.mock('../../state/attachments', async () => (await import('./test-attachments')).fakeUiAttachments());
 * ```
 *
 * The fakes follow the documented contract (spec §12, the module's JSDoc); tests read the calls from
 * `uiAttachmentsMock()` (the same vi.fn objects the mocked module exports).
 */
import type { Attachment, Position } from '../../../shared';

interface FakeUiAttachments {
  assetUrl: (file: string) => string;
  uploadAsset: ReturnType<typeof vi.fn>;
  attachFiles: ReturnType<typeof vi.fn<(graph: string, nodeId: string, files: readonly File[], opts?: unknown) => Promise<Attachment[]>>>;
  replaceAttachmentFile: ReturnType<typeof vi.fn>;
  createNodesForFiles: ReturnType<typeof vi.fn<(graph: string, files: readonly File[], position: Position, opts?: { asReference?: boolean }) => Promise<string[]>>>;
  filesFromDataTransfer: (dt: DataTransfer | null | undefined) => File[];
  dragHasFiles: (dt: DataTransfer | null | undefined) => boolean;
}

let current: FakeUiAttachments | null = null;

/** `assetUrl` as documented: `/api/assets/<name after assets/>`, URI-encoded. */
export function fakeAssetUrl(file: string): string {
  return `/api/assets/${encodeURIComponent(file.replace(/^assets\//, ''))}`;
}

/** Module factory for `vi.mock('…/state/attachments', …)`. */
export function fakeUiAttachments(): FakeUiAttachments {
  current = {
    assetUrl: fakeAssetUrl,
    uploadAsset: vi.fn(),
    attachFiles: vi.fn(async () => []),
    replaceAttachmentFile: vi.fn(),
    createNodesForFiles: vi.fn(async () => []),
    filesFromDataTransfer: (dt) => {
      if (!dt) return [];
      const files = Array.from(dt.files ?? []);
      if (files.length) return files;
      const out: File[] = [];
      for (const item of Array.from(dt.items ?? [])) {
        if (item.kind !== 'file') continue;
        const f = item.getAsFile();
        if (f) out.push(f);
      }
      return out;
    },
    dragHasFiles: (dt) => !!dt && Array.from(dt.types ?? []).includes('Files'),
  };
  return current;
}

/** The mocked module's functions (after `vi.mock` ran the factory). */
export function uiAttachmentsMock(): FakeUiAttachments {
  if (!current) throw new Error('state/attachments is not mocked in this test file');
  return current;
}

/** A File for tests (jsdom's File). */
export function testFile(name: string, type: string, bytes = 'x'): File {
  return new File([bytes], name, { type });
}

/** A fake DataTransfer carrying files (jsdom has none). */
export function fileTransfer(files: File[], extraTypes: string[] = []): DataTransfer {
  const list = Object.assign([...files], { item: (i: number) => files[i] ?? null });
  const dt = {
    types: [...(files.length ? ['Files'] : []), ...extraTypes],
    files: list,
    items: files.map((f) => ({ kind: 'file', type: f.type, getAsFile: () => f })),
    dropEffect: 'none',
    effectAllowed: 'all',
    getData: () => '',
    setData: () => {},
  };
  // a structural stand-in: jsdom has no DataTransfer constructor
  return dt as unknown as DataTransfer;
}

/** An attachment (test data). */
export function att(name: string, mime: string, patch: Partial<Attachment> = {}): Attachment {
  const ext = mime.split('/')[1]?.replace('svg+xml', 'svg').replace('mpeg', 'mp3') ?? 'bin';
  return { file: `assets/0123456789abcdef-${name.replace(/\s+/g, '-')}${name.includes('.') ? '' : `.${ext}`}`, name, role: 'reference', mime, ...patch };
}

