/** html.ts: escaping and the meta-tag injection used for the terminal token (spec §11). */
import { escapeHtml, htmlPage, injectMeta } from './html';

describe('escapeHtml', () => {
  it('escapes the five HTML specials', () => {
    expect(escapeHtml(`<a href="x" title='y'>&</a>`)).toBe('&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;');
  });
});

describe('injectMeta', () => {
  it('right after <head> (with attributes, any case)', () => {
    expect(injectMeta('<!doctype html><html><head><title>t</title></head></html>', 'n', 'c')).toBe('<!doctype html><html><head><meta name="n" content="c"><title>t</title></head></html>');
    expect(injectMeta('<HTML><HEAD lang="en">x', 'n', 'c')).toBe('<HTML><HEAD lang="en"><meta name="n" content="c">x');
  });
  it('not into <header>', () => {
    expect(injectMeta('<!doctype html><body><header>h</header>', 'n', 'c')).toBe('<!doctype html><meta name="n" content="c"><body><header>h</header>');
  });
  it('after the doctype, else at the start', () => {
    expect(injectMeta('  <!DOCTYPE html>\n<div>', 'n', 'c')).toBe('  <!DOCTYPE html><meta name="n" content="c">\n<div>');
    expect(injectMeta('<div id="root"></div>', 'n', 'c')).toBe('<meta name="n" content="c"><div id="root"></div>');
    expect(injectMeta('', 'n', 'c')).toBe('<meta name="n" content="c">');
  });
  it('escapes name and content', () => {
    expect(injectMeta('<head>', 'a"b', '<x>&"\'')).toBe('<head><meta name="a&quot;b" content="&lt;x&gt;&amp;&quot;&#39;">');
  });
  it('only the first <head>', () => {
    expect(injectMeta('<head></head><template><head></head></template>', 'n', 'c')).toBe('<head><meta name="n" content="c"></head><template><head></head></template>');
  });
});

describe('htmlPage', () => {
  it('escapes the title', () => {
    expect(htmlPage('<t>', '<p>b</p>')).toContain('<title>&lt;t&gt;</title>');
  });
});
