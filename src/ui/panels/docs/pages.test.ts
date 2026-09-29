import {
  NODE_REFERENCE_PAGE,
  PAGE_ORDER,
  buildPages,
  extractHeadings,
  pageIdFromPath,
  plainText,
  resolveDocLink,
  slugify,
  titleOf,
} from './pages';

describe('pageIdFromPath', () => {
  it('takes the file name without .md', () => {
    expect(pageIdFromPath('../../../../docs/user/getting-started.md')).toBe('getting-started');
    expect(pageIdFromPath('/docs/user/index.md')).toBe('index');
    expect(pageIdFromPath('faq.MD')).toBe('faq');
    expect(pageIdFromPath('C:\\x\\docs\\user\\agent.md')).toBe('agent');
  });
});

describe('slugify', () => {
  it('follows GitHub-style anchors', () => {
    expect(slugify('Getting started')).toBe('getting-started');
    expect(slugify('Ports & wires')).toBe('ports--wires');
    expect(slugify('  What is `vibegraph`?  ')).toBe('what-is-vibegraph');
    expect(slugify('Fan-in / fan-out')).toBe('fan-in--fan-out');
    expect(slugify('Über Größe')).toBe('über-größe');
    expect(slugify('F5 — compile')).toBe('f5--compile');
    expect(slugify('')).toBe('');
  });
});

describe('plainText', () => {
  it('strips inline markdown', () => {
    expect(plainText('**Bold** and *it* and `code` and [link](x.md) ~~s~~')).toBe('Bold and it and code and link s');
    expect(plainText('A_b_c snake_case')).toBe('A_b_c snake_case');
  });
});

describe('extractHeadings', () => {
  it('lists headings with depth, text, unique ids and 1-based lines; skips code fences', () => {
    const md = ['# Title', '', 'text', '## Install', '```', '# not a heading', '```', '## Install', '### The `wait` loop', '~~~', '## nope', '~~~', '#### Deep'].join('\n');
    expect(extractHeadings(md)).toEqual([
      { depth: 1, text: 'Title', id: 'title', line: 1 },
      { depth: 2, text: 'Install', id: 'install', line: 4 },
      { depth: 2, text: 'Install', id: 'install-1', line: 8 },
      { depth: 3, text: 'The wait loop', id: 'the-wait-loop', line: 9 },
      { depth: 4, text: 'Deep', id: 'deep', line: 13 },
    ]);
  });

  it('handles CRLF, trailing #s and requires a space after #', () => {
    expect(extractHeadings('# A ##\r\n#nope\r\n## B')).toEqual([
      { depth: 1, text: 'A', id: 'a', line: 1 },
      { depth: 2, text: 'B', id: 'b', line: 3 },
    ]);
  });
});

describe('titleOf', () => {
  it('uses the first h1, else a fallback', () => {
    expect(titleOf('intro\n# Hello *there*\n# Second', 'x')).toBe('Hello there');
    expect(titleOf('no heading', 'getting-started')).toBe('Getting started');
  });
});

describe('buildPages', () => {
  it('orders index first, then PAGE_ORDER, then the rest alphabetically', () => {
    const raw = {
      '/d/zeta.md': '# Zeta',
      '/d/faq.md': '# FAQ',
      '/d/index.md': '# Welcome',
      '/d/alpha.md': '# Alpha',
      '/d/getting-started.md': '# Getting started',
    };
    const pages = buildPages(raw);
    expect(pages.map((p) => p.id)).toEqual(['index', 'getting-started', 'faq', 'alpha', 'zeta']);
    expect(pages[0]).toMatchObject({ id: 'index', title: 'Welcome' });
    expect(pages[0].headings[0].id).toBe('welcome');
  });

  it('PAGE_ORDER starts with index and does not contain the generated page', () => {
    expect(PAGE_ORDER[0]).toBe('index');
    expect(PAGE_ORDER).not.toContain(NODE_REFERENCE_PAGE);
    expect(new Set(PAGE_ORDER).size).toBe(PAGE_ORDER.length);
  });
});

describe('resolveDocLink', () => {
  const pages = new Set(['index', 'concepts', 'getting-started']);
  const r = (href: string, current = 'index') => resolveDocLink(href, current, pages);

  it('routes page links in every spelling', () => {
    expect(r('concepts.md')).toEqual({ kind: 'page', page: 'concepts' });
    expect(r('./concepts.md')).toEqual({ kind: 'page', page: 'concepts' });
    expect(r('concepts.md#ports--wires')).toEqual({ kind: 'page', page: 'concepts', anchor: 'ports--wires' });
    expect(r('docs:concepts')).toEqual({ kind: 'page', page: 'concepts' });
    expect(r('docs:concepts#x')).toEqual({ kind: 'page', page: 'concepts', anchor: 'x' });
    expect(r(`docs:${NODE_REFERENCE_PAGE}`)).toEqual({ kind: 'page', page: NODE_REFERENCE_PAGE });
    expect(r(`${NODE_REFERENCE_PAGE}.md`)).toEqual({ kind: 'page', page: NODE_REFERENCE_PAGE });
    expect(r('getting%2Dstarted.md')).toEqual({ kind: 'page', page: 'getting-started' });
  });

  it('routes same-page anchors', () => {
    expect(r('#install', 'getting-started')).toEqual({ kind: 'page', page: 'getting-started', anchor: 'install' });
  });

  it('routes node types and graphs', () => {
    expect(r('node:audio/dac')).toEqual({ kind: 'node', name: 'audio/dac' });
    expect(r('graph:examples/synth')).toEqual({ kind: 'graph', name: 'examples/synth' });
  });

  it('keeps external links external', () => {
    expect(r('https://example.com/x')).toEqual({ kind: 'external', href: 'https://example.com/x' });
    expect(r('http://127.0.0.1:4747/preview/latest/')).toEqual({ kind: 'external', href: 'http://127.0.0.1:4747/preview/latest/' });
    expect(r('mailto:a@b.c')).toEqual({ kind: 'external', href: 'mailto:a@b.c' });
  });

  it('flags unknown targets (missing pages, files outside the docs, dangerous schemes)', () => {
    expect(r('missing.md')).toEqual({ kind: 'unknown', href: 'missing.md' });
    expect(r('docs:missing')).toEqual({ kind: 'unknown', href: 'docs:missing' });
    expect(r('../spec.md')).toEqual({ kind: 'unknown', href: '../spec.md' });
    expect(r('javascript:alert(1)')).toEqual({ kind: 'unknown', href: 'javascript:alert(1)' });
    expect(r('node:')).toEqual({ kind: 'unknown', href: 'node:' });
    expect(r('')).toEqual({ kind: 'unknown', href: '' });
  });
});
