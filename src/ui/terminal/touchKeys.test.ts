import { keySequence, withCtrl } from './touchKeys';

it('arrows follow the cursor key mode; Ctrl has its own', () => {
  const plain = { app: false, ctrl: false };
  expect((['up', 'down', 'right', 'left'] as const).map((k) => keySequence(k, plain))).toEqual(['\x1b[A', '\x1b[B', '\x1b[C', '\x1b[D']);
  expect(keySequence('up', { app: true, ctrl: false })).toBe('\x1bOA');
  expect(keySequence('left', { app: true, ctrl: true })).toBe('\x1b[1;5D');
  expect((['escape', 'tab', 'enter'] as const).map((k) => keySequence(k, { app: true, ctrl: true }))).toEqual(['\x1b', '\t', '\r']);
});

it('Ctrl changes the next character typed, and nothing else', () => {
  expect(['c', 'C', 'd', '[', ' ', '?'].map(withCtrl)).toEqual(['\x03', '\x03', '\x04', '\x1b', '\x00', '\x7f']);
  expect(['1', 'ä', 'hello', '\r', ''].map(withCtrl)).toEqual(['1', 'ä', 'hello', '\r', '']);
});
