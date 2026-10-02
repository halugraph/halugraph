/**
 * Spec §13.7 Preview access, Inside the workspace: `HostedInfo.localPreviewBaseUrl` is the project server's own preview
 * listener, and it comes from the untrusted workspace. The gateway — all of cloud mode's code — never reads, frames,
 * links or follows it (the UI and the dashboard have their own scan). The one mention allowed is a text: the preview
 * host's 401 page tells agents where to look (`pages.ts`, `previewSignInPage`).
 */
import fs from 'node:fs';
import path from 'node:path';

const CLOUD = path.resolve(__dirname, '..');
/** The 401 page's words for agents: text, not code. */
const ALLOWED = '<code>hosted.localPreviewBaseUrl</code>';

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...sources(p));
    else if (/\.(ts|tsx|mts|cts|js|mjs)$/.test(e.name) && !/\.test\.(ts|tsx)$/.test(e.name)) out.push(p);
  }
  return out;
}

describe('the workspace-local preview address never reaches the gateway (spec §13.7 Preview access)', () => {
  it('no source of src/cloud names localPreviewBaseUrl, but for the 401 page\'s text for agents', () => {
    const files = sources(CLOUD);
    expect(files.length).toBeGreaterThan(50);
    const offenders: string[] = [];
    let allowed = 0;
    for (const f of files) {
      const text = fs.readFileSync(f, 'utf8');
      allowed += text.split(ALLOWED).length - 1;
      const rest = text.split(ALLOWED).join('');
      rest.split('\n').forEach((line, i) => {
        if (/localpreviewbaseurl/i.test(line)) offenders.push(`${path.relative(CLOUD, f)}:${i + 1}: ${line.trim()}`);
      });
    }
    expect(offenders).toEqual([]);
    // the guard is not vacuous: the page's text is where it is said to be
    expect(allowed).toBe(1);
    expect(fs.readFileSync(path.join(CLOUD, 'gateway', 'pages.ts'), 'utf8')).toContain(ALLOWED);
  });
});
