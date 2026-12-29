/**
 * *(assistants, spec §13.19)* What the user sees of their own assistant: "via Claude" at a message and an answer, live, after a
 * reload and after a restart, and a question only the window answers. The test plays the gateway (the header) and the project's
 * python client the agent; no assistant and no agent CLI is used.
 */
import type { APIRequestContext, Page } from '@playwright/test';
import { VIA_HEADER, viaHeaderValue } from '../src/shared/assistants';
import { expect, test, type HlgProject } from './fixtures';

test.slow(true, 'python client runs and a restart (see stored-conversation.spec.ts)');

const throughClaude = (request: APIRequestContext, hlg: HlgProject, path: string, data: object) =>
  request.post(new URL(path, hlg.url).href, { data, headers: { [VIA_HEADER]: viaHeaderValue('Claude') } });

async function openTimeline(page: Page, hlg: HlgProject) {
  await page.goto(hlg.url);
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true && window.__halugraph.store.getState().server !== null);
  await page.evaluate(() => window.__halugraph!.workbench.showPanel('agent'));
  return page.locator('[data-tour="agent"]').getByRole('log', { name: 'Agent timeline' });
}
const openQuestion = async (request: APIRequestContext, hlg: HlgProject): Promise<{ id: string; pageOnly: boolean }> => {
  let question: { id: string; pageOnly: boolean } | undefined;
  await expect(async () => {
    [question] = (await (await request.get(new URL('api/brief', hlg.url).href)).json()).questions;
    expect(question).toBeTruthy();
  }).toPass();
  return question!;
};

test('a message and an answer through an assistant say so, also after a reload and a restart', async ({ page, hlg, request }) => {
  let timeline = await openTimeline(page, hlg);
  expect((await throughClaude(request, hlg, 'api/agent/message', { text: 'Make the jump higher', view: 'chat' })).status()).toBe(200);
  await expect(timeline.getByTestId('timeline-user')).toContainText('via Claude');
  const got = await hlg.client(['wait', '--timeout', '5']);
  expect(got.json).toMatchObject({ text: 'Make the jump higher', via: { name: 'Claude' } });

  const asked = hlg.client(['ask', 'Double jump too?', '--choice', 'Yes', '--choice', 'No']);
  const { id } = await openQuestion(request, hlg);
  expect((await throughClaude(request, hlg, `api/dialogs/${id}/answer`, { action: 'Yes' })).status()).toBe(200);
  expect((await asked).json).toMatchObject({ action: 'Yes', hint: expect.stringContaining('Claude, a voice assistant, passed on this answer.') });
  await expect(timeline.getByTestId('timeline-dialog')).toContainText('You answered Yes via Claude');

  await page.reload();
  timeline = await openTimeline(page, hlg);
  await expect(timeline.getByTestId('timeline-user')).toContainText('via Claude');
  await expect(timeline.getByTestId('timeline-dialog')).toContainText('You answered Yes via Claude');
  await hlg.restart();
  timeline = await openTimeline(page, hlg);
  await expect(timeline.getByTestId('timeline-user')).toContainText('via Claude');
  await expect(timeline.getByTestId('timeline-dialog')).toContainText('You answered Yes via Claude');
});

test('a question that begins with [in the window] refuses the assistant and is answered in the window', async ({ page, hlg, request }) => {
  const timeline = await openTimeline(page, hlg);
  const asked = hlg.client(['ask', '[in the window] Delete the old levels?', '--choice', 'Delete', '--choice', 'Keep']);
  const question = page.getByRole('dialog').filter({ hasText: 'Delete the old levels?' });
  await expect(question).toBeVisible();
  await expect(question).not.toContainText('[in the window]');
  const { id, pageOnly } = await openQuestion(request, hlg);
  expect(pageOnly).toBe(true);
  const refused = await throughClaude(request, hlg, `api/dialogs/${id}/answer`, { action: 'Delete' });
  expect([refused.status(), (await refused.json()).code]).toEqual([403, 'page-only']);
  await expect(question).toBeVisible();
  await question.getByRole('button', { name: 'Keep' }).click();
  const answer = (await asked).json;
  expect(answer).toMatchObject({ status: 'answered', action: 'Keep' });
  expect(answer).not.toHaveProperty('hint');
  await expect(timeline.getByTestId('timeline-dialog')).toContainText('You answered Keep');
  await expect(timeline.getByTestId('timeline-dialog')).not.toContainText('via');
});
