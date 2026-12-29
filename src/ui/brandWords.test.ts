/**
 * *(brands, spec §13.18)* Every sentence of the editor and the dashboard that names halugraph goes through `say` or `BRAND`
 * (`brand.ts`), so that a site with a brand never shows the other name.
 */
import fs from 'node:fs';
import path from 'node:path';

const NAME = /(?<![\w/.-])halugraph(?:\.com| AI\b)?(?![\w/-]|\.[a-z])/;
/** Shown on the user's own computer only, about the desktop program, or written into files of the project. */
const ALLOWED = [
  'Is halugraph still running? Start it again with: halugraph <project folder>',
  'Run halugraph on your computer',
  '# halugraph nodes — paste into a halugraph graph',
  "const OWN_DESCRIPTION = 'Scratch graph of the halugraph tutorial",
  // panels/docs/siteGuide.ts: what is replaced, and the line that says why the name is still there
  '.replace(/https:',
  '.replace(/((?:<id>',
  '.replace(/halugraph\\.cc',
  'const PREVIEWS_RE =',
  '    [/',
  "  'terminal-and-agents': [[/^On halugraph",
  ".replace(/halugraph(",
  'const PROGRAM_RE =',
  "[/(?<=",
  "[/halugraph's MCP tools",
  'runs on halugraph. Commands, file names',
  'not halugraph sketch data',
  'made by a newer halugraph',
  ": 'halugraph.com');",
  '`**halugraph** ${version}',
  '/^halugraph: initialize project/',
];
const code = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ' ')).replace(/(^|\s)\/\/.*$/gm, '$1');

/** Where an agent's name stands whatever a site offers: what each one is called, its own options and notes, and what is said without a list. */
const AGENTS_OK: [RegExp, RegExp, string][] = [
  [/^(ui\/launcher\/(model|state)\.ts|ui\/launcher\/AgentLauncher\.tsx)$/, /./, 'rows, notes and help of the agent that was chosen from the list'],
  [/^ui\/tutorial\/steps\.ts$/, /./, 'step 10: `listedAgentBody` with a list (siteLeaks.test.tsx renders all)'],
  [/^ui\/components\/AgentConnectCard\.tsx$/, /./, 'one line for each of `BY_HAND` (siteLeaks.test.tsx)'],
  [/^ui\/panels\/docs\/siteGuideEdits\.ts$/, /./, 'the guide\'s words before the names and lists are put in (siteLeaks.test.tsx reads the result)'],
  [/^ui\/panels\/docs\/siteGuide\.ts$/, /_RE = |^ +(\[\/|(cloud|editor): \[\[|'terminal-and-agents': \[\[\/)/, 'what is replaced'],
  [/^dashboard\/AccountCards\.tsx$/, /for OpenCode, paid for by/, 'only when the list has it'],
  [/./, /BRAND\.agents === null|mayName\(|const CONTINUE/, 'only without a list, or when it is on it'],
];

it('no visible text names an AI whatever the site offers', () => {
  const found: string[] = [];
  for (const dir of ['ui', 'dashboard'])
    for (const f of fs.readdirSync(path.join(__dirname, '..', dir), { recursive: true }) as string[]) {
      if (!/\.tsx?$/.test(f) || /\.test\.|test-?(kit|utils)|(^|[\\/])test[\\/]/i.test(f)) continue;
      const file = `${dir}/${f.split(path.sep).join('/')}`;
      code(fs.readFileSync(path.join(__dirname, '..', dir, f), 'utf8'))
        .split('\n')
        .forEach((l, i) => {
          if (/Claude Code|\bCodex\b|\bOpenCode\b/.test(l) && !AGENTS_OK.some(([where, what]) => where.test(file) && what.test(l))) found.push(`${file}:${i + 1}: ${l.trim().slice(0, 140)}`);
        });
    }
  expect(found).toEqual([]);
});

it('no visible text spells the name out', () => {
  const found: string[] = [];
  for (const root of ['.', '../dashboard'].map((d) => path.join(__dirname, d)))
    for (const f of fs.readdirSync(root, { recursive: true }) as string[]) {
      if (!/\.tsx?$/.test(f) || /\.test\.|test-?(kit|utils)|(^|[\\/])test[\\/]|^(brand\.ts|main\.tsx)$|siteGuideEdits\.ts$/i.test(f)) continue;
      const lines = code(fs.readFileSync(path.join(root, f), 'utf8')).split('\n');
      lines.forEach((l, i) => {
        // the id of the site's AI and of the program, in code
        const rest = l.replace(/(['"])halugraph\1/g, '').replace(/^\s*halugraph: |const halugraph =|[!(]halugraph\b(?= \?| \|\||[ )]+&&)|\bhalugraph \?/g, '');
        if (NAME.test(rest) && !/\bsay[(`]|console\./.test(l) && !ALLOWED.some((a) => l.includes(a))) found.push(`${f}:${i + 1}: ${l.trim().slice(0, 120)}`);
      });
    }
  expect(found).toEqual([]);
});
