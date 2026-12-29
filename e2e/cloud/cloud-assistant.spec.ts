/**
 * *(assistants, spec §13.19)* A user's assistant and their open project page, side by side: what it sends appears in the chat as "via …",
 * live; what it answers closes the question on the page; a question that begins with [in the window] stays for the page. The assistant is
 * scripts/assistant-try.mjs, the agent the fake `claude`; nothing real is contacted.
 */
import { test as base, expect } from '@playwright/test';
import { tryAssistant } from '../../scripts/assistant-try.mjs';
import { BROWSER_ARGS } from '../project';
import { CLOUD_BROWSER_ARGS, cloudFixtures, type CloudFixtures } from '../cloud';

const test = base.extend<CloudFixtures>(cloudFixtures);
test.use({ launchOptions: { args: [...BROWSER_ARGS, ...CLOUD_BROWSER_ARGS] }, cloudOptions: { fakeAgents: { talks: true }, config: { assistants: { clients: ['local'], extra: [] } } } });
test.skip(process.platform === 'win32', 'cloud mode is Linux-only (spec §13); cloudPlatformProblem is tested on every OS');

const VIA = 'via A program on this computer';

test('what the assistant sends and answers is on the open page, and a question for the window stays there', async ({ page, cloud }) => {
  test.setTimeout(240_000);
  const bob = await cloud.api('bob');
  await bob.createProject('space-jump', { name: 'Space jump' });
  const { token } = await tryAssistant({ site: cloud.url, keep: true, out: () => {} });
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await page.request.post(`${cloud.url.replace(/\/$/, '')}/_/mcp`, {
      headers: { authorization: `Bearer ${token}`, 'mcp-protocol-version': '2025-11-25', accept: 'application/json, text/event-stream' },
      data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { project: 'space-jump', ...args } } },
    });
    expect(r.status()).toBe(200);
    const [speech, data] = (await r.json()).result.content as { text: string }[];
    return { speech: speech.text, data: JSON.parse(data?.text ?? '{}') };
  };

  await cloud.signIn(page, 'bob', { returnPath: '/bob/space-jump/' });
  await expect(page.locator('[data-tour="menubar"]')).toContainText('Space jump', { timeout: 120_000 });
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true && window.__halugraph.store.getState().server !== null);
  await page.evaluate(() => window.__halugraph!.workbench.showPanel('agent'));
  const timeline = page.locator('[data-tour="agent"]').getByRole('log', { name: 'Agent timeline' });

  // nobody works there yet: the message waits, and the page shows it at once
  const sent = await call('ws_send', { text: 'Make the jump higher' });
  expect(sent.speech).toContain('nobody is working there yet');
  await expect(timeline.getByTestId('timeline-user')).toContainText('Make the jump higher');
  await expect(timeline.getByTestId('timeline-user')).toContainText(VIA);

  // the launcher starts the fake one (HALUGRAPH_AGENT_PATH, first on PATH)
  await page.evaluate(async () => {
    const token = document.querySelector('meta[name="halugraph-terminal-token"]')!.getAttribute('content')!;
    const r = await fetch('api/agents/launch', { method: 'POST', headers: { 'content-type': 'application/json', 'x-halugraph-terminal-token': token }, body: JSON.stringify({ agent: 'claude', cols: 100, rows: 30 }) });
    if (!r.ok) throw new Error(`launch answered ${r.status}`);
  });
  await expect(timeline).toContainText('The jump is a third higher now.', { timeout: 60_000 });
  expect(cloud.fakeAgentLaunches().map((l) => l.agent)).toEqual(['claude']);

  // a question: the assistant hears it, its answer closes it on the page
  expect((await call('ws_send', { text: 'Add a level and build it' })).speech).toContain('What you have not saved in the open window yet is not part of it.');
  const question = page.getByRole('dialog').filter({ hasText: 'Double jump too?' });
  await expect(question).toBeVisible({ timeout: 30_000 });
  const asked = await call('ws_status', {});
  expect(asked.speech).toContain('It asks: Double jump too? The choices are Yes or No.');
  expect((await call('ws_answer', { question: asked.data.questions[0].id, choice: 'Yes' })).data.state).toBe('answered');
  await expect(question).toBeHidden();
  await expect(timeline.getByTestId('timeline-dialog')).toContainText(`You answered Yes ${VIA}`);
  await expect.poll(async () => (await call('ws_status', {})).data.build?.state, { timeout: 60_000 }).toBe('succeeded');

  // one that only the window may answer
  await call('ws_send', { text: 'Delete the old levels' });
  const serious = page.getByRole('dialog').filter({ hasText: 'Delete the old levels?' });
  await expect(serious).toBeVisible({ timeout: 30_000 });
  const { data } = await call('ws_status', {});
  expect((await call('ws_answer', { question: data.questions[0].id, choice: 'Delete' })).speech).toBe('Please answer this one in the project window.');
  await expect(serious).toBeVisible();
  await serious.getByRole('button', { name: 'Keep' }).click();
  await expect(timeline).toContainText('I kept the old levels.', { timeout: 30_000 });
  expect((await call('ws_status', {})).speech).toContain('It says: I kept the old levels.');
});
