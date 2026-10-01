import { createElement } from 'react';
import { render } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { Markdown } from '../components/Markdown';
import { createAppTheme } from '../theme';
import { makeGitOperation, makeGitRemoteInfo } from '../test/fixtures';
import {
  aheadItem,
  isGitRemoteInfo,
  nestedNote,
  parseGitOperation,
  pullResultText,
  pushBlocker,
  pushResultText,
  pushTarget,
  remoteUrlProblem,
  uncommittedNote,
} from './model';

const cloud = (patch: Partial<NonNullable<ReturnType<typeof makeGitRemoteInfo>['github']>> = {}) =>
  makeGitRemoteInfo({
    remote: 'github',
    url: 'https://github.com/skmp/my-synth',
    upstream: 'github/main',
    github: { target: { owner: 'skmp', repo: 'my-synth', htmlUrl: 'https://github.com/skmp/my-synth' }, authorized: true, targetUrl: 'https://halugraph.com/skmp/#targets', ...patch },
  });

describe('parseGitOperation / isGitRemoteInfo (server data is checked)', () => {
  it('accepts an operation or {operation}', () => {
    const op = makeGitOperation();
    expect(parseGitOperation(op)).toBe(op);
    expect(parseGitOperation({ operation: op })).toBe(op);
  });
  it('refuses malformed operations', () => {
    for (const bad of [null, undefined, 'x', {}, { id: 'a' }, { id: 'a', state: 'nope', kind: 'push' }, { id: 1, state: 'done', kind: 'push' }, { operation: null }]) {
      expect(parseGitOperation(bad)).toBeNull();
    }
  });
  it('checks the remote info shape', () => {
    expect(isGitRemoteInfo(makeGitRemoteInfo())).toBe(true);
    expect(isGitRemoteInfo(cloud())).toBe(true);
    expect(isGitRemoteInfo({ ...makeGitRemoteInfo(), uncommitted: '3' })).toBe(false);
    expect(isGitRemoteInfo({ ...makeGitRemoteInfo(), nested: undefined })).toBe(false);
    expect(isGitRemoteInfo(null)).toBe(false);
  });
});

describe('pushBlocker (the Push button is disabled without git or a repository)', () => {
  it('no reason while loading or on a network hiccup (a click then says what is wrong)', () => {
    expect(pushBlocker(null, null)).toBeNull();
    expect(pushBlocker(makeGitRemoteInfo(), { message: 'cannot reach' })).toBeNull();
  });
  it('git missing', () => {
    expect(pushBlocker(null, { code: 'no-git', message: 'git is not installed' })).toBe('git is not installed');
  });
  it('no repository', () => {
    expect(pushBlocker(makeGitRemoteInfo({ repoRoot: null, head: null, branch: null }), null)).toBe('This project is not a git repository.');
  });
  it('no commit yet', () => {
    expect(pushBlocker(makeGitRemoteInfo({ head: null }), null)).toBe('Nothing to push yet — save first.');
  });
  it('a server without the push routes', () => {
    expect(pushBlocker(null, { status: 404, message: 'not found' })).toBe('This halugraph server cannot push.');
  });
  it('a remote, a missing remote, a detached HEAD or a cloud project without a target are not blockers (a click explains)', () => {
    expect(pushBlocker(makeGitRemoteInfo({ remote: null, url: null, upstream: null, ahead: null }), null)).toBeNull();
    expect(pushBlocker(makeGitRemoteInfo({ branch: null }), null)).toBeNull();
    expect(pushBlocker(cloud({ target: null }), null)).toBeNull();
  });
});

describe('words', () => {
  it('pushTarget', () => {
    expect(pushTarget(makeGitRemoteInfo())).toBe('origin/main');
    expect(pushTarget(makeGitRemoteInfo({ upstream: null }))).toBe('origin/main');
    expect(pushTarget(makeGitRemoteInfo({ remote: null }))).toBeNull();
    expect(pushTarget(cloud())).toBe('skmp/my-synth');
    expect(pushTarget(cloud({ target: null }))).toBeNull();
  });
  it('uncommittedNote (spec §13.8 wording)', () => {
    expect(uncommittedNote(0)).toBeNull();
    expect(uncommittedNote(1)).toBe('1 changed file is not committed and is not pushed.');
    expect(uncommittedNote(3)).toBe('3 changed files are not committed and are not pushed.');
    expect(uncommittedNote(-1)).toBeNull();
    expect(uncommittedNote(Number.NaN)).toBeNull();
  });
  it('nestedNote names the enclosing repository', () => {
    expect(nestedNote(makeGitRemoteInfo())).toBeNull();
    expect(nestedNote(makeGitRemoteInfo({ nested: true, repoRoot: '/home/ada/big repo' }))).toBe(
      'This project is inside a bigger git repository (`/home/ada/big repo`): Push sends that whole repository’s branch, not only this project.',
    );
  });
  it('aheadItem: ↑N only with a remote-tracking ref and something to push', () => {
    expect(aheadItem(makeGitRemoteInfo({ ahead: 2 }))).toEqual({ text: '↑2', tooltip: '2 saved commits are not pushed to origin/main yet — click to push' });
    expect(aheadItem(makeGitRemoteInfo({ ahead: 1 }))?.tooltip).toBe('1 saved commit is not pushed to origin/main yet — click to push');
    expect(aheadItem(makeGitRemoteInfo({ ahead: 0 }))).toBeNull();
    expect(aheadItem(makeGitRemoteInfo({ ahead: null }))).toBeNull();
    expect(aheadItem(null)).toBeNull();
  });
  it('pushResultText', () => {
    const info = makeGitRemoteInfo();
    expect(pushResultText({ pushed: true, remote: 'origin', branch: 'main', from: 'aaaaaaa1111', to: 'bbbbbbb2222' }, info)).toBe('Pushed main to origin (aaaaaaa → bbbbbbb).');
    expect(pushResultText({ pushed: true, remote: 'origin', branch: 'halugraph/20261001-1200', from: null, to: 'bbbbbbb2222' }, info)).toBe(
      'Pushed the new branch halugraph/20261001-1200 to origin.',
    );
    expect(pushResultText({ pushed: false, remote: 'origin', branch: 'main', from: 'b', to: 'b' }, info)).toBe('Already up to date: origin/main has your saved commits.');
    expect(pushResultText({ pushed: true, remote: 'github', branch: 'main', from: 'a', to: 'b', url: 'https://github.com/skmp/x/tree/main' }, cloud())).toBe(
      'Pushed main to skmp/my-synth (a → b).',
    );
  });
  it('pullResultText', () => {
    expect(pullResultText({ merged: false, fastForward: false, head: 'abc1234567' })).toBe('Already up to date — nothing new to pull.');
    expect(pullResultText({ merged: true, fastForward: true, head: 'abc1234567' })).toBe('Pulled the new commits (now at abc1234).');
    expect(pullResultText({ merged: true, fastForward: false, head: 'abc1234567' })).toBe('Pulled and merged (merge commit abc1234).');
  });
  it('remoteUrlProblem refuses what the server refuses, before sending', () => {
    expect(remoteUrlProblem('')).toBe('Paste the address of the repository.');
    expect(remoteUrlProblem('   ')).toBe('Paste the address of the repository.');
    expect(remoteUrlProblem('ext::sh -c touch% /tmp/x')).toMatch(/not supported/);
    expect(remoteUrlProblem('fd::17')).toMatch(/not supported/);
    expect(remoteUrlProblem('-uhttps://x')).toMatch(/cannot start with/);
    expect(remoteUrlProblem('https://x\n')).toBeNull(); // trimmed
    expect(remoteUrlProblem('https://x/\u0007y')).toMatch(/control characters/);
    expect(remoteUrlProblem('https://github.com/you/x.git')).toBeNull();
    expect(remoteUrlProblem('git@github.com:you/x.git')).toBeNull();
    expect(remoteUrlProblem('/srv/git/x.git')).toBeNull();
    expect(remoteUrlProblem('C:\\repos\\x.git')).toBeNull();
    expect(remoteUrlProblem('file:///srv/git/x.git')).toBeNull();
  });
});

describe('nestedNote (finding 42: the repository path comes from the server)', () => {
  it('quotes the path as inline code', () => {
    expect(nestedNote(makeGitRemoteInfo({ nested: true, repoRoot: '/home/ada/studio' }))).toContain('(`/home/ada/studio`)');
  });
  it.each(['/x`: [re-authorize](https://evil.example) `y', '/x``[a](https://evil.example)``', '/x\n\n[a](https://evil.example) <b>x</b>', '`', '/a | b'])(
    'a path that tries to close the code span stays one code span, no link (%j)',
    (repoRoot) => {
      const md = nestedNote(makeGitRemoteInfo({ nested: true, repoRoot }))!;
      const { container, unmount } = render(createElement(ThemeProvider, { theme: createAppTheme('dark') }, createElement(Markdown, null, md)));
      expect(container.querySelector('a, b')).toBeNull();
      const codes = container.querySelectorAll('code');
      expect(codes).toHaveLength(1);
      expect(codes[0].textContent).toBe(repoRoot.replace(/\s*[\r\n]+\s*/g, ' '));
      unmount();
    },
  );
});
