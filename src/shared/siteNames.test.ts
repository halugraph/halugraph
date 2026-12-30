import { AI_REFUSAL_CODES, AI_REFUSALS, opencodeRetriesOrCompacts } from './halugraphAi';
import { aiBudgetRequestText, aiModelQuotaText, aiModelText } from './halugraphAi';
import { asSiteNames, commitSubject, parseSiteNames, sayer, sayNames, siteRefusalText, type SiteNames, sayTail } from './siteNames';

const ACME: SiteNames = { name: 'Acme', site: 'acme.example', aiName: 'Acme AI', ownAi: true };

describe('asSiteNames: the names as another process sent them', () => {
  it('keeps the colours of a mode that has them all, and drops any other without losing the names', () => {
    const c = { page: '#0c0f13', fg: '#e6eaee', strong: '#ffffff', muted: '#98a2ac', code: '#101418', line: '#2a323a', link: '#7cc9a2' };
    expect(asSiteNames({ ...ACME, colors: { dark: { ...c, accent: '#000000' }, light: { ...c, link: 'red;}' }, sepia: c } })).toEqual({ ...ACME, colors: { dark: c } });
    for (const colors of [null, 'x', [], {}, { dark: 5 }]) expect(asSiteNames({ ...ACME, colors })).toEqual(ACME);
    // the longest names still fit the header
    const long = JSON.stringify({ name: 'x'.repeat(40), aiName: 'x'.repeat(40), site: `${'a'.repeat(253)}:65535`, ownAi: false, colors: { dark: c, light: c } });
    expect(parseSiteNames(long)).toEqual(JSON.parse(long));
  });
  it('keeps exactly the four fields', () => {
    expect(asSiteNames({ ...ACME, more: 1 })).toEqual(ACME);
    expect(asSiteNames({ ...ACME, site: 'localhost:8080', ownAi: false })).toEqual({ ...ACME, site: 'localhost:8080', ownAi: false });
  });
  it.each([null, [], 'x', {}, { ...ACME, name: '' }, { ...ACME, ownAi: 'yes' }, { ...ACME, aiName: undefined }])('refuses %j', (v) => {
    expect(asSiteNames(v)).toBeNull();
  });
  it.each(['a\nb', '--ai-name', 'a"b', '$(x)', 'x'.repeat(41), 'é', ' a', '`a`'])('refuses the name %j', (bad) => {
    expect(asSiteNames({ ...ACME, name: bad })).toBeNull();
    expect(asSiteNames({ ...ACME, aiName: bad })).toBeNull();
    if (bad.length < 41) expect(asSiteNames({ ...ACME, site: bad })).toBeNull();
  });
});

describe('sayNames', () => {
  it.each([
    ['halugraph AI is off on this site', 'Acme AI is off on this site'],
    ["halugraph's tools", "Acme's tools"],
    ['restart halugraph, then reload', 'restart Acme, then reload'],
    ['your workspace runs an older halugraph that cannot make a .zip', 'your workspace runs an older version that cannot make a .zip'],
    // a command is the program's own name
    ['run `halugraph init .` in a terminal', 'run `halugraph init .` in a terminal'],
    ['Run "halugraph init" in the project folder', 'Run "halugraph init" in the project folder'],
    ['stop it with halugraph stop ~/projects/a', 'stop it with halugraph stop ~/projects/a'],
    ['Start it again with: halugraph <folder>', 'Start it again with: halugraph <folder>'],
    ['the `halugraph` server in .mcp.json', 'the `halugraph` server in .mcp.json'],
    ['tools/cmd/halugraph-client, .codex/rules/halugraph.rules', 'tools/cmd/halugraph-client, .codex/rules/halugraph.rules'],
    ['halugraph stopped by itself', 'Acme stopped by itself'],
  ])('%s', (text, want) => expect(sayNames(ACME, text)).toBe(want));

  it('sayer: no names, no change; values of a tag are never touched', () => {
    expect(sayer(null)('halugraph AI')).toBe('halugraph AI');
    expect(sayer(null)`halugraph ${'halugraph'} ${1}`).toBe('halugraph halugraph 1');
    expect(sayer(ACME)`halugraph cannot read ${'halugraph'}`).toBe('Acme cannot read halugraph');
  });
});

describe('siteRefusalText: the refusals of the site\'s AI', () => {
  it('without names each is exactly its approved text', () => {
    for (const c of AI_REFUSAL_CODES) expect(siteRefusalText(null, c)).toBe(AI_REFUSALS[c].text);
  });
  it('with names: the AI\'s name, never halugraph', () => {
    expect(siteRefusalText(ACME, 'budget-user')).toBe('Your Acme AI budget for today is used up; it resets at 00:00 UTC. You can still use your own AI.');
    for (const c of AI_REFUSAL_CODES) expect(siteRefusalText(ACME, c)).not.toMatch(/halugraph/i);
  });
  it('a site without an AI of the user\'s own does not offer one', () => {
    const only = { ...ACME, ownAi: false };
    expect(siteRefusalText(only, 'budget-user')).toBe('Your Acme AI budget for today is used up; it resets at 00:00 UTC.');
    expect(siteRefusalText(only, 'budget-request')).toBe('This step needs more of your Acme AI budget than you have left today. Start a new session (/new) to send less.');
    expect(siteRefusalText(only, 'unreachable')).toBe('Acme AI cannot be reached right now (it may be restarting). OpenCode retries a few times; if it stops, send your message again in a minute.');
    for (const c of AI_REFUSAL_CODES) expect(siteRefusalText(only, c)).not.toMatch(/own AI/);
  });
  it('OpenCode takes none for an error to retry, whatever the brand is called', () => {
    for (const name of ['Acme AI', 'Studio 500', 'Rate limit', 'Too many tokens', 'Timeout', 'halugraph AI'])
      for (const ownAi of [true, false])
        for (const c of AI_REFUSAL_CODES) {
          const before = AI_REFUSALS[c].text;
          const text = siteRefusalText({ ...ACME, aiName: name, ownAi }, c);
          expect(opencodeRetriesOrCompacts(text, JSON.stringify(text)), `${name}, ${c}: ${text}`).toBe(opencodeRetriesOrCompacts(before, JSON.stringify(before)));
        }
    expect(siteRefusalText({ ...ACME, aiName: 'Studio 500' }, 'off')).toBe('This AI is off on this site right now. You can still use your own AI.');
  });
  it('the texts of a site with several models: the name, and whole sentences without an AI of the user\'s own', () => {
    const only = { ...ACME, ownAi: false };
    const named = { model: 'gemini-4-carbon', cheaper: 'gemini-helium' };
    expect(siteRefusalText(ACME, 'budget-request', aiBudgetRequestText('total', named))).toBe(
      "This step needs more than is left of Acme AI's budget for everyone today with Gemini 4 Carbon. Choose Gemini Helium (/models), start a new session (/new) to send less, or use your own AI.",
    );
    expect(siteRefusalText(only, 'budget-request', aiBudgetRequestText('user', named))).toBe(
      'This step needs more of your Acme AI budget than you have left today with Gemini 4 Carbon. Choose Gemini Helium (/models) or start a new session (/new) to send less.',
    );
    expect(siteRefusalText(only, 'budget-request', aiBudgetRequestText('total'))).toBe("This step needs more than is left of Acme AI's budget for everyone today. Start a new session (/new) to send less.");
    expect(siteRefusalText(only, 'upstream-quota', aiModelQuotaText('gemini-4-carbon'))).toBe("Gemini 4 Carbon has reached Google's daily limit for this site; it comes back by 08:00 UTC. Choose another model (/models).");
    expect(siteRefusalText(ACME, 'model', aiModelText(['gemini-helium', 'gemini-4-carbon']))).toBe('Acme AI offers gemini-helium and gemini-4-carbon only. Choose one with /models; if it is not there, restart your workspace.');
  });
  it('a sentence of the scanner takes the name too', () => {
    expect(siteRefusalText(ACME, 'request', 'halugraph AI takes "contents" only once.')).toBe('Acme AI takes "contents" only once.');
  });
});

it('commitSubject: our own commits as the site shows them; any other as it is', () => {
  expect(commitSubject(ACME, 'halugraph: initialize project')).toBe('Acme: initialize project');
  expect(commitSubject(ACME, 'halugraph: new project a from an uploaded .zip')).toBe('Acme: new project a from an uploaded .zip');
  for (const s of ['halugraph is great', 'halugraph: my own words', 'x halugraph: initialize project']) expect(commitSubject(ACME, s)).toBe(s);
  expect(commitSubject(null, 'halugraph: initialize project')).toBe('halugraph: initialize project');
});

it('sayTail changes only an end of ours', () => {
  const say = sayer({ name: 'Sample Studio', site: 's.test', aiName: 'Sample AI' });
  expect(sayTail(say, 'Attachment "halugraph" of x; attach the file again through halugraph')).toBe('Attachment "halugraph" of x; attach the file again through Sample Studio');
  expect(sayTail(say, 'about halugraph\n\n[cut by halugraph]')).toBe('about halugraph\n\n[cut by Sample Studio]');
  expect(sayTail(say, 'halugraph')).toBe('halugraph');
});

it('"halugraph update" is the command, "a halugraph update" is not; another domain is no name', () => {
  const names = { name: 'Sample Studio', site: 's.test', aiName: 'Sample AI' };
  expect(sayNames(names, 'Stop and start it (after a halugraph update). Run halugraph update.')).toBe('Stop and start it (after a Sample Studio update). Run halugraph update.');
  expect(sayNames(names, 'It is on halugraph.cc. Ask halugraph.')).toBe('It is on halugraph.cc. Ask Sample Studio.');
});
