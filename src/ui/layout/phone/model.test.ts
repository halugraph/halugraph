import { DIVIDER, MENUS } from '../../commands/menus';
import { NOT_IN_MORE, backFrom, moreGroups, navScreens, panelTitle, screenOf } from './model';

it('screenOf: everything but the conversation, a graph and the Preview is under More', () => {
  expect(['agent', 'graph:synth/voice', 'preview', 'more', 'problems', 'node:dac', 'docs:index', 'terminal:t1'].map(screenOf)).toEqual(['chat', 'graph', 'preview', 'more', 'more', 'more', 'more', 'more']);
});

describe('navScreens', () => {
  it('full: all four, whatever there is', () => {
    expect(navScreens('full', [], 'agent')).toEqual(['chat', 'graph', 'preview', 'more']);
  });

  it('simple: a screen comes with what it shows, More with the first; no bar before that', () => {
    expect(navScreens('simple', [], 'agent')).toEqual([]);
    expect(navScreens(null, [], 'agent')).toEqual([]);
    expect(navScreens('simple', ['graph'], 'agent')).toEqual(['chat', 'graph', 'more']);
    expect(navScreens('simple', ['graph', 'preview'], 'agent')).toEqual(['chat', 'graph', 'preview', 'more']);
    // on screen without having anything: the way back is there
    expect(navScreens('simple', [], 'graph:main')).toEqual(['chat', 'graph', 'more']);
    expect(navScreens('simple', [], 'problems')).toEqual([]);
  });
});

it('backFrom: one up, a called graph to its caller, the terminal of a start to the chat', () => {
  const none = { calledBy: false, launch: null };
  expect(backFrom('agent', none)).toBeNull();
  expect(['graph:main', 'preview', 'more'].map((p) => backFrom(p, none))).toEqual([{ to: 'chat' }, { to: 'chat' }, { to: 'chat' }]);
  expect(backFrom('graph:echo', { ...none, calledBy: true })).toEqual({ to: 'caller' });
  expect(backFrom('problems', none)).toEqual({ to: 'more' });
  expect(backFrom('terminal:t1', none)).toEqual({ to: 'more' });
  expect(backFrom('terminal:t1', { ...none, launch: 'terminal:t1' })).toEqual({ to: 'chat' });
});

it('panelTitle', () => {
  expect([panelTitle('more'), panelTitle('problems'), panelTitle('node:audio/dac'), panelTitle('docs:index'), panelTitle('terminal:t1', 'bash'), panelTitle('terminal')]).toEqual(['More', 'Problems', 'dac', 'Documentation', 'bash', 'Terminal']);
});

it('moreGroups: every menu item once, but for the ones named as having another place', () => {
  const items = moreGroups().flatMap((g) => g.items);
  expect(new Set(items).size).toBe(items.length);
  const menus = MENUS.flatMap((m) => m.items).filter((i) => i !== DIVIDER);
  expect(menus.filter((i) => !items.includes(i)).sort()).toEqual([...NOT_IN_MORE].sort());
  expect(moreGroups()[0].items).toEqual(['view.explorer', 'view.library', 'view.problems', 'view.compiles', 'view.history', 'view.welcome', 'view.terminal']);
});
