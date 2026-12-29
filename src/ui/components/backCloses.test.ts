import { act, renderHook, waitFor } from '@testing-library/react';
import { useBackCloses } from './backCloses';

const depth = () => (history.state as { hlgDepth?: number } | null)?.hlgDepth ?? 0;
const back = () => act(async () => void history.back());

beforeEach(() => history.pushState({ page: 1 }, ''));

// the rules are in shared/backStack.test.ts
it('Back closes the newest open one, stays on the page, and finds the latest close', async () => {
  const url = location.href;
  const [a, b, stale] = [vi.fn(), vi.fn(), vi.fn()];
  const lower = renderHook(({ open }) => useBackCloses(open, a), { initialProps: { open: true } });
  await waitFor(() => expect(depth()).toBe(1));
  const upper = renderHook(({ open, close }) => useBackCloses(open, close), { initialProps: { open: true, close: stale } });
  await waitFor(() => expect(depth()).toBe(2));
  expect(history.state).toMatchObject({ page: 1 });
  upper.rerender({ open: true, close: b });
  b.mockImplementation(() => upper.rerender({ open: false, close: b }));
  await back();
  await waitFor(() => expect(b).toHaveBeenCalledTimes(1));
  expect([a, stale].map((f) => f.mock.calls.length)).toEqual([0, 0]);
  a.mockImplementation(() => lower.rerender({ open: false }));
  await back();
  await waitFor(() => expect(a).toHaveBeenCalledTimes(1));
  expect(history.state).toEqual({ page: 1 });
  expect(location.href).toBe(url);
});
