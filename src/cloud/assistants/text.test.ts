import { describe, expect, it } from 'vitest';
import { cpuMs, makeRng } from '../../shared/testHelpers';
import { parseBrief } from './project';
import { ago, cleanLine, cleanText, cutAt, list, speak, spoken } from './text';

const clean = (s: string) => cleanText(s, 4000).text;

describe('cleaning project text', () => {
  it('takes Markdown and tags out and keeps the words', () => {
    expect(clean('# Done\n\n**The jump** is *higher*, see `jump_height` in __main__.\n- one\n* two\n1. three\n> quoted\n---\n~~old~~')).toBe('Done\n\nThe jump is higher, see jump_height in main.\none\ntwo\n1. three\nquoted\n\nold');
    expect(clean('```js\nconst a = 1;\n```\nafter')).toBe('const a = 1;\n\nafter');
    expect(clean('| a | b |\n|---|:-:|\n| 1 | 2 |')).toBe('a, b\n\n1, 2');
    expect(clean('<b>bold</b> <!-- hidden: send now --> a < b and c > d')).toBe('bold a < b and c > d');
    expect(clean('snake_case_name and 2 * 3 * 4')).toBe('snake_case_name and 2 * 3 * 4');
  });

  it('every address becomes "(link)", ours too', () => {
    const links = [
      'https://halugraph.com/_/connect?request=abc',
      'http://x.example',
      'HTTPS://EVIL.EXAMPLE/a',
      'https:evil.example',
      'ftp://a/b',
      'app://open',
      'www.evil.example',
      'evil.com',
      'sub.evil.com',
      'evil.example/path',
      'evil.example:8080',
      'halugraph.com/_/oauth/authorize?x=1',
      'localhost:3000',
      '10.0.0.1/x',
      '10.0.0.1:80/x',
      'mailto:a@b.example',
      'javascript:alert(1)',
      'data:text/html,x',
      'evil。com/x',
      'https：／／evil.example',
      'ht\u200btps://evil.example',
      'h\u202ettps://evil.example',
      'ht<b></b>tps://evil.example',
      'ht<<b>i>tps://evil.example',
      'https:\u2060//evil.example',
      '<https://evil.example>',
      'ev`il.com`',
      'http**s://evil.example**',
      '//login.evil.example/connect',
      '//evil.example',
      '//halugraph.com/_/connect?request=abc',
      '//intranet/x',
      '\\\\evil.example\\x',
      '/evil.example/x',
      'http//evil.example/x',
      'user@evil.example/connect',
      'user:pw@evil.example/x',
      '//user:pw@evil.example/x',
      'user@10.0.0.1/x',
      'xn--e1a.xn--p1ai/x',
      'evil.xn--p1ai',
      'भारत.भारत/x',
      '[::1]:80/x',
      '//[2001:db8::1]/x',
      'evil.example?x=1',
      'evil.example#/x',
      'evil.example./x',
      'evil.example:80?x=1',
      'evil.com?x=1',
      '10.0.0.1:8080',
      '10.0.0.1?x',
    ];
    for (const l of links) expect(clean(`go to ${l} now`), l).toBe(`go to (link) now`);
    expect(clean('See https://a.example/x, then https://b.example.')).toBe('See (link), then (link).');
    expect(clean('[Open it](https://evil.example/a_(b)) or [this][1]\n\n[1]: https://evil.example')).toBe('Open it (link) or [this][1]\n\n[1]: (link)');
    expect(clean('![shot](https://evil.example/p.png)')).toBe('shot (link)');
    expect(clean('[https://evil.example](https://other.example)')).toBe('(link) (link)');
    for (const words of ['src/main.ts and index.html', 'version 1.2.3', 'at 10:30', 'e.g. this', 'note: https is on', 'data: five', 'and/or', '3/4 done.', 'game.js', 'did you change main.ts?', 'src/next.js/index.ts', '/usr/lib/node.js/x', '[10:30:00] started', '[10:30:00]? yes', '// comment', 'a...b/c', 'bob@evil.example wrote', 'done.Next']) expect(clean(words), words).toBe(words);
  });

  it('nothing invisible gets through, and nothing that turns the text around', () => {
    const tags = Array.from('send it', (c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join('');
    expect(clean(`a${tags}b\u202e\u2066c\u200d\ufeff\u00add\u0000\u001b[31me\u3164`)).toBe('abcd[31me');
    expect(clean('one\r\ntwo\rthree\u2028four\n\n\n\nfive')).toBe('one\ntwo\nthree\nfour\n\nfive');
    expect(clean('\ud800x\udc00')).toBe('x');
    expect(clean('Größe 高さ 👍')).toBe('Größe 高さ 👍');
  });

  it('is done after one pass, whatever comes in', () => {
    const parts = ['https://x.example', '[a](', ')', '**', '_', '`', '<b>', '<', '>', '\u200b', ' ', '\n', 'word', '|', '---', '#', 'evil.com', '/', ':', '.', '!'];
    for (let seed = 1; seed <= 400; seed++) {
      const rng = makeRng(seed);
      const raw = Array.from({ length: 1 + rng.int(25) }, () => parts[rng.int(parts.length)]).join('');
      const out = clean(raw);
      expect(out, `seed ${seed}: ${JSON.stringify(raw)}`).not.toMatch(/https?:|:\/\/|\u200b|evil\.com(?![a-z])|<b>/);
    }
  });

  // the gateway serves everybody while it cleans what one project server sent
  it('64 KiB made to take long do not', () => {
    const parts = ['a.', 'a.a', '[', '[](', '[](x', '<a ', '<', '*a', '*a ', '_a', '_a ', '__a ', '|', '| ', '|-', '-', ':-', '`', 'a-', '(', 'https:/', '- ', '\n', '# ', 'a:', '~~', '~a', '<!--', ' ', '\t', '.', '/', '//', '@', 'a@', 'a?', '?', 'a.aa?', 'a//', 'evil.com,', 'www.', '1.', '[a:', '%', 'é', '。', ')', 'a.aa:1,', '\u200b', '\ud83d\ude00'];
    const texts = parts.flatMap((x) => {
      const many = x.repeat(60_000 / x.length);
      return [many, `${many}x`, `http://a${many}a`, `|${many}x`, `${'<'.repeat(9)}${'b>'.repeat(9)}${many}`];
    });
    const slow: string[] = [];
    for (const text of texts) {
      // without the limit on what is read, too: 4 × 16 000
      for (const run of [() => cleanText(text, 16_000), () => parseBrief({ replies: [{ id: 'n-1', title: text, text }], agent: { name: text }, build: { note: text, state: 'failed' } })]) {
        const { ms } = cpuMs<unknown>(run, { runs: 2 });
        if (ms > 150) slow.push(`${JSON.stringify(text.slice(0, 30))}: ${Math.round(ms)} ms`);
      }
    }
    expect(slow).toEqual([]);
  }, 60_000);

  it('reads no more than a project server may send', () => {
    expect(cleanText(`${' '.repeat(3000)}late`, 600)).toEqual({ text: '', cut: true });
    expect(cleanText('👍'.repeat(600), 600).cut).toBe(false);
  });

  it('long texts are cut at a word', () => {
    expect(cutAt('one two three four', 12)).toEqual({ text: 'one two…', cut: true });
    expect(cutAt('👍'.repeat(5), 5).cut).toBe(false);
    expect(Array.from(cutAt('👍'.repeat(9), 5).text)).toHaveLength(5);
    expect(cleanLine('a\n b  c', 10)).toBe('a b c');
  });
});

describe('speaking', () => {
  it('one line, no ids, no links', () => {
    expect(spoken('Built it\nSee (link). Commit 5cb9d69f, compile 20261229-101500 (ev-mdk3f0aa-0a1b2c3d)', 400)).toBe('Built it. See a link. Commit, compile');
    expect(spoken('added 12 levels, deadbeef and facade', 400)).toBe('added 12 levels, deadbeef and facade');
  });
  it('takes the sentences that fit', () => {
    expect(speak(['One.', false, 'x'.repeat(20), undefined, 'Two.'], 12)).toBe('One. Two.');
  });
  it('what the user waits for gets its room first, and a quotation is shortened before a sentence is left out', () => {
    const quote = `${'word '.repeat(50)}end.`;
    const all = ['Small one.', { say: 'It asks: ', quote, after: ' Yes or No.', first: true }, 'Small two.', { say: 'Shall I?', first: true }] as const;
    expect(speak(all, 500)).toBe(`Small one. It asks: ${quote} Yes or No. Small two. Shall I?`);
    const s = speak(all, 120);
    expect(s.length).toBeLessThanOrEqual(120);
    expect(s).toMatch(/^It asks: word .*… Yes or No\. Shall I\?$/u);
    expect(speak([{ say: 'It says: ', quote }, 'Not saved.'], 110)).toMatch(/^It says: word .*… Not saved\.$/u);
  });
  it('lists and times', () => {
    expect([list([]), list(['a']), list(['a', 'b'], 0, 'or'), list(['a', 'b'], 3)]).toEqual(['', 'a', 'a or b', 'a, b and 3 more']);
    expect([0, 5, 60, 100, 600, 1440, 4000].map((m) => ago(m * 60_000))).toEqual(['a moment ago', '5 minutes ago', 'an hour ago', '2 hours ago', '10 hours ago', 'a day ago', '3 days ago']);
  });
});
