/**
 * The user documentation itself (docs/user/*.md): every page exists and is listed, every internal
 * link and anchor resolves, and keyboard-and-mouse.md documents every registered keybinding.
 */
import { builtinCommands } from '../../commands/builtin';
import { commandKeys, formatKeybinding } from '../../commands/registry';
import { CANVAS_BINDINGS } from '../../editors/graph/keymap';
import { DOC_PAGES, DOC_PAGE_IDS, DOCS_SEARCH_INDEX } from './content';
import { NODE_REFERENCE_PAGE, PAGE_ORDER, resolveDocLink } from './pages';

const templateNodes = import.meta.glob('../../../../templates/project/nodes/**/*.yaml', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
const templateGraphs = import.meta.glob('../../../../templates/project/graphs/**/*.yml', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;

const entityName = (path: string, root: string) => path.slice(path.indexOf(root) + root.length).replace(/\.ya?ml$/, '');
const NODE_TYPES = new Set(Object.keys(templateNodes).map((p) => entityName(p, '/nodes/')));
const GRAPHS = new Set(Object.keys(templateGraphs).map((p) => entityName(p, '/graphs/')));

/** Markdown without fenced code blocks and inline code spans (links inside code are not links). */
function withoutCode(md: string): string {
  return md.replace(/^(\s{0,3})(`{3,}|~{3,})[^\n]*\n[\s\S]*?\n\s{0,3}\2[^\n]*$/gm, '').replace(/(`+)[\s\S]*?\1/g, '');
}

/** Every [text](href) link of a page. */
function linksOf(md: string): string[] {
  const out: string[] = [];
  const re = /!?\[(?:[^\]\\]|\\.)*\]\(\s*<?([^)\s>]*)>?(?:\s+"[^"]*")?\s*\)/g;
  for (const m of withoutCode(md).matchAll(re)) out.push(m[1]);
  return out;
}

/** Contents of all inline code spans, normalized (no spaces around "+", lower case). */
function codeSpans(md: string): Set<string> {
  const set = new Set<string>();
  for (const m of md.matchAll(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g)) set.add(norm(m[2].trim()));
  return set;
}

const norm = (s: string) => s.replace(/\s*\+\s*/g, '+').toLowerCase();

/** Fenced code blocks: their lines and the 0-based source line of the opening fence. */
function codeBlocks(md: string): Array<{ line: number; lines: string[] }> {
  const out: Array<{ line: number; lines: string[] }> = [];
  const lines = md.split('\n');
  let open: { line: number; lines: string[] } | null = null;
  lines.forEach((l, i) => {
    if (/^\s{0,3}```/.test(l)) {
      if (open) {
        out.push(open);
        open = null;
      } else open = { line: i, lines: [] };
    } else if (open) open.lines.push(l);
  });
  return out;
}

/** Monospace cells of a string: emoji shown as emoji (🔔 ⛔) take two cells, everything else one. */
function cells(line: string): string[] {
  const out: string[] = [];
  for (const ch of line) {
    out.push(ch);
    if (/\p{Emoji_Presentation}/u.test(ch)) out.push('');
  }
  return out;
}

function displayWidth(line: string): number {
  return cells(line).length;
}

/**
 * Boxes drawn with ┌─┐ │ └─┘ whose sides do not line up: for every top edge "┌───┐", the cells
 * below each corner must continue the side (│ ├ ┤ ┼) down to the bottom corner.
 */
function misalignedBoxes(lines: string[]): Array<{ row: number; what: string }> {
  const grid = lines.map(cells);
  const at = (r: number, c: number) => grid[r]?.[c] ?? ' ';
  const out: Array<{ row: number; what: string }> = [];
  grid.forEach((row, r) => {
    row.forEach((ch, c) => {
      if (ch !== '┌') return;
      // The top edge runs to the next ┐ on the row (it may carry a title: "┌ File Edit … ┐").
      let e = c + 1;
      while (e < row.length && at(r, e) !== '┐' && at(r, e) !== '┌') e++;
      if (at(r, e) !== '┐') return;
      for (const [col, side, corner] of [
        [c, /[│├┼┤]/, '└'],
        [e, /[│┤┼├]/, '┘'],
      ] as const) {
        let rr = r + 1;
        while (rr < grid.length && side.test(at(rr, col))) rr++;
        if (at(rr, col) !== corner) out.push({ row: rr, what: `box at column ${c} (row ${r + 1}): expected ${corner} or a side at column ${col}, found "${at(rr, col)}"` });
      }
    });
  });
  return out;
}

const page = (id: string) => {
  const p = DOC_PAGES.find((x) => x.id === id);
  if (!p) throw new Error(`missing page ${id}`);
  return p;
};

describe('docs/user pages', () => {
  it('finds the template files (sanity)', () => {
    expect(NODE_TYPES.has('audio/dac')).toBe(true);
    expect(GRAPHS.has('examples/poly-synth')).toBe(true);
  });

  it('has exactly the pages of PAGE_ORDER, in that order', () => {
    expect(DOC_PAGES.map((p) => p.id)).toEqual([...PAGE_ORDER]);
  });

  it.each(PAGE_ORDER)('%s has one h1 title and real content', (id) => {
    const p = page(id);
    expect(p.headings.filter((h) => h.depth === 1)).toHaveLength(1);
    expect(p.headings[0].depth).toBe(1);
    expect(p.markdown.length).toBeGreaterThan(1500);
    expect(p.title.length).toBeGreaterThan(2);
  });

  it('page titles are unique', () => {
    const titles = DOC_PAGES.map((p) => p.title);
    expect(new Set(titles).size).toBe(titles.length);
  });

  it('every link resolves: pages, anchors, node types, graphs; externals are https', () => {
    const broken: string[] = [];
    for (const p of DOC_PAGES) {
      for (const href of linksOf(p.markdown)) {
        const link = resolveDocLink(href, p.id, DOC_PAGE_IDS);
        const where = `${p.id}.md → ${href}`;
        switch (link.kind) {
          case 'unknown':
            broken.push(`${where} (unknown target)`);
            break;
          case 'external':
            if (!/^https:\/\//.test(link.href) && !link.href.startsWith('mailto:')) broken.push(`${where} (use https)`);
            break;
          case 'node':
            if (!NODE_TYPES.has(link.name)) broken.push(`${where} (no such node type)`);
            break;
          case 'graph':
            if (!GRAPHS.has(link.name)) broken.push(`${where} (no such graph)`);
            break;
          case 'page':
            if (link.page !== NODE_REFERENCE_PAGE && link.anchor && !page(link.page).headings.some((h) => h.id === link.anchor)) {
              broken.push(`${where} (no heading #${link.anchor} in ${link.page})`);
            }
            break;
        }
      }
    }
    expect(broken).toEqual([]);
  });

  it('every page links to at least one other page, and the index links to every page', () => {
    const indexTargets = new Set(
      linksOf(page('index').markdown)
        .map((h) => resolveDocLink(h, 'index', DOC_PAGE_IDS))
        .flatMap((l) => (l.kind === 'page' ? [l.page] : [])),
    );
    for (const id of PAGE_ORDER.filter((x) => x !== 'index')) expect(indexTargets, id).toContain(id);
    expect(indexTargets).toContain(NODE_REFERENCE_PAGE);
    for (const p of DOC_PAGES) {
      const others = linksOf(p.markdown).map((h) => resolveDocLink(h, p.id, DOC_PAGE_IDS)).filter((l) => l.kind === 'page' && l.page !== p.id);
      expect(others.length, p.id).toBeGreaterThan(0);
    }
  });

  it('never links to repository files outside docs/user (they do not exist inside the app)', () => {
    for (const p of DOC_PAGES) for (const href of linksOf(p.markdown)) expect(href, `${p.id}: ${href}`).not.toMatch(/^\.\.\//);
  });

  it('diagrams fit the page (at most 100 columns) and their boxes line up', () => {
    const problems: string[] = [];
    for (const p of DOC_PAGES) {
      for (const block of codeBlocks(p.markdown)) {
        // Diagrams must not scroll sideways (a diagram cut in half says nothing); long command lines
        // and terminal output may.
        const diagram = block.lines.some((l) => /[─│┌┐└┘├┤▶◀]/.test(l));
        block.lines.forEach((l, i) => {
          if (diagram && displayWidth(l) > 100) problems.push(`${p.id}.md:${block.line + i + 1} is ${displayWidth(l)} columns wide`);
        });
        for (const m of misalignedBoxes(block.lines)) problems.push(`${p.id}.md:${block.line + m.row + 1}: ${m.what}`);
      }
    }
    expect(problems).toEqual([]);
  });

  it('the box checker finds a box whose right side is off by one (sanity)', () => {
    expect(misalignedBoxes(['┌──┐', '│ab│', '└──┘'])).toEqual([]);
    expect(misalignedBoxes(['┌──┐', '│abc│', '└──┘']).length).toBeGreaterThan(0);
    expect(misalignedBoxes(['┌──┐ 🔔', '│ab│', '└──┘'])).toEqual([]);
    expect(misalignedBoxes(['🔔┌──┐', '│ab│', '└──┘']).length).toBeGreaterThan(0);
  });

  it('the search index covers every page', () => {
    expect(DOCS_SEARCH_INDEX.map((d) => d.page)).toEqual([...PAGE_ORDER]);
    for (const d of DOCS_SEARCH_INDEX) expect(d.sections.length).toBeGreaterThan(1);
  });
});

describe('keyboard-and-mouse.md', () => {
  const md = page('keyboard-and-mouse').markdown;
  const spans = codeSpans(md);

  it('mentions every keybinding registered by the built-in commands', () => {
    const missing: string[] = [];
    for (const cmd of builtinCommands()) {
      for (const k of commandKeys(cmd)) {
        const shown = formatKeybinding(k, false);
        if (!spans.has(norm(shown))) missing.push(`${cmd.id}: ${shown}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('mentions every key the graph canvas handles (editors/graph/keymap.ts)', () => {
    const missing: string[] = [];
    for (const { keys } of CANVAS_BINDINGS) {
      for (const k of keys) {
        const shown = formatKeybinding(k, false);
        if (!spans.has(norm(shown))) missing.push(shown);
      }
    }
    expect(missing).toEqual([]);
  });

  it('mentions every graph canvas key of spec §7.3', () => {
    const keys = ['Delete', 'Backspace', 'Ctrl+Z', 'Ctrl+Shift+Z', 'Ctrl+Y', 'Ctrl+C', 'Ctrl+X', 'Ctrl+V', 'Ctrl+D', 'Ctrl+A', 'Space', 'Tab', 'F2', 'Ctrl+G', 'F', 'Ctrl+0', 'Enter', 'Esc', 'Shift'];
    expect(keys.filter((k) => !spans.has(norm(k)))).toEqual([]);
    for (const arrow of ['↑', '↓', '←', '→']) expect(spans).toContain(arrow);
  });

  it('describes every mouse gesture of spec §7.3, including bulk rewiring and right-click menus', () => {
    const text = md.toLowerCase();
    for (const phrase of [
      'left-drag',
      'box-select',
      'middle-drag',
      'right-drag',
      'pan',
      'wheel',
      'zoom',
      'double-click',
      'right-click',
      'drag from a port',
      'drop on empty canvas',
      "drag a wire's end",
      'shift+left-drag',
      'pick up all wires',
      'same side',
      'quick-add',
      'library',
      'add node…',
      'paste',
      'select all',
      'fit view',
      'open subgraph',
      'rename',
      'duplicate',
      'disconnect all',
      'extract to subgraph',
      'ask agent about this node',
      'disconnect',
      'remove',
    ]) {
      expect(text, phrase).toContain(phrase);
    }
  });

  it('explains Ctrl on macOS and the input-safe keys', () => {
    expect(md).toMatch(/Cmd/);
    expect(md).toMatch(/While you type/);
  });
});
