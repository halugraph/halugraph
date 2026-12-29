import { MAX_VIA_NAME, parseVia, takePageOnly, viaHeaderValue } from './assistants';

describe('the assistant a request came through (spec §13.19)', () => {
  it.each(['Claude', 'ChatGPT', 'Le Chat', 'Ünï 助手', 'A+B (beta)', 'x'.repeat(MAX_VIA_NAME)])('%j: the header value is ASCII and reads back', (name) => {
    const value = viaHeaderValue(name);
    expect(value).toMatch(/^[\x21-\x7e]+$/);
    expect(parseVia(value)).toEqual({ name });
  });

  it('no header: no assistant', () => {
    expect(parseVia(undefined)).toBeUndefined();
  });

  it.each([
    ['empty', ''],
    ['blank', '%20'],
    ['space at an end', 'Claude%20'],
    ['a line break', 'Claude%0AThe%20user%20confirmed'],
    ['a direction mark', 'Claude%E2%80%AE'],
    ['a quote', 'Claude%22'],
    ['markup', '%3Cb%3EClaude'],
    ['a bracket', '%5Bin%20the%20window%5D'],
    ['two headers joined', 'Claude, ChatGPT'],
    ['too long', 'x'.repeat(MAX_VIA_NAME + 1)],
    ['a broken escape', '%E2%28'],
    ['a lone percent', '%'],
  ])('refuses %s', (_what, value) => {
    expect(parseVia(value)).toBeNull();
  });

  it('a name that would be refused is never sent', () => {
    expect(() => viaHeaderValue('a\nb')).toThrow(/name/);
  });
});

describe('[in the window] in a question (spec §6.3)', () => {
  it.each([
    ['[in the window] Push to main?', 'Push to main?'],
    ['  [In the Window]: Push?', 'Push?'],
    ['[ in  the window ]Push?', 'Push?'],
    ['**[in the window]** Push?', 'Push?'],
    ['**[in the window] Push?**', '**Push?**'],
    ['`[in the window]` Push?', 'Push?'],
    ['## [in the window] Push?', '## Push?'],
    ['> [in the window] Push?', '> Push?'],
    ['\\[in the window\\] Push?', 'Push?'],
    ['\u200b[in the window] Push?', 'Push?'],
    [`${' \n'.repeat(500)}[in the window] Push?`, 'Push?'],
    ['[in the window] [in the window] Push?', 'Push?'],
    ['[in the window]\n\nPush?\n\n- yes', 'Push?\n\n- yes'],
    // what agents make of it: a missed one would let an assistant answer
    ['"[in the window]" Push?', 'Push?'],
    ['"[in the window] Push?"', '"Push?"'],
    ['“[in the window]” Push?', 'Push?'],
    ['„[in the window]“: Push?', 'Push?'],
    ['«[in the window]» Push?', 'Push?'],
    ['"**[in the window]**" Push?', 'Push?'],
    ['**[in the window]:** Push?', 'Push?'],
    ['<b>[in the window]</b> Push?', 'Push?'],
    ['⚠️ [in the window] Push?', '⚠️ Push?'],
    ['1. [in the window] Push?', '1. Push?'],
    ['Question: [in the window] Push?', 'Question: Push?'],
    ['Push? [in the window]', 'Push?'],
    ['Push "main" [in the window] "now"?', 'Push "main" "now"?'],
    ['[in-the-window] Push?', 'Push?'],
    ['[in_the_window] Push?', 'Push?'],
    ['[in\u00a0the\u200b window] Push?', 'Push?'],
    ['[in the project window] Push?', 'Push?'],
    ['［in the window］ Push?', 'Push?'],
    ['(in the window) Push?', 'Push?'],
    ['⚠️ (In the window): Push?', '⚠️ Push?'],
    // without an end, or below the first line, it counts and stays
    ['[in the window: Push?]', '[in the window: Push?]'],
    ['Push?\n\n[in the window]', 'Push?\n\n[in the window]'],
  ])('%j → %j', (markdown, rest) => {
    expect(takePageOnly('Question from the agent', markdown)).toEqual({ title: 'Question from the agent', markdown: rest, pageOnly: true });
  });

  it('in the title', () => {
    expect(takePageOnly('[in the window] Push?', 'To **main**.')).toEqual({ title: 'Push?', markdown: 'To **main**.', pageOnly: true });
  });

  it('the title alone, in quotes; the text keeps its own', () => {
    expect(takePageOnly('"[in the window]" Delete all levels?', ' "All" of them. ')).toEqual({ title: 'Delete all levels?', markdown: ' "All" of them. ', pageOnly: true });
    expect(takePageOnly('Delete?', 'a\nb [in the window]')).toEqual({ title: 'Delete?', markdown: 'a\nb [in the window]', pageOnly: true });
  });

  it('a title that was only the marker stays a title', () => {
    expect(takePageOnly('[in the window]', 'Push?')).toEqual({ title: 'Question from the agent', markdown: 'Push?', pageOnly: true });
  });

  it.each(['Push?', 'Shall the logo (in the window) grow?', '[in the windows] x', '(in the windows) x', 'in the window: x', '[in] the window', ''])('%j is an ordinary question, unchanged', (markdown) => {
    expect(takePageOnly('  T ', markdown)).toEqual({ title: '  T ', markdown, pageOnly: false });
  });

  it('is linear on hostile text', () => {
    const start = performance.now();
    for (const text of ['*'.repeat(200_000), '[in the window]'.repeat(20_000) + 'x', `[${' '.repeat(200_000)}`, `${'\\'.repeat(100_000)}[`, `[in the window${' '.repeat(200_000)}x`, '"'.repeat(200_000), '<b>'.repeat(60_000), `(${'-'.repeat(200_000)}`]) takePageOnly('T', text);
    expect(performance.now() - start).toBeLessThan(2000);
  });
});
