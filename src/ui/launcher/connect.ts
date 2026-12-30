/**
 * *(chat first, spec §7.5)* "How to connect" from anywhere: {@link showConnect} shows the Agent panel, whose info column has
 * the launcher while no agent is connected; the plain chat, which has no info column, follows `useConnect` and opens the
 * launcher at the end of the conversation (`panels/agent/ChatLayout.tsx`).
 */
import { create } from 'zustand';
import { useStore } from '../state/store';
import { workbench } from '../state/workbench';
import { unlessAutoStarted } from './autoStartState';
import { agentTerminals } from './model';

/** The last request for the launcher; `focus`: the keyboard goes into it. A new object each time. */
export const useConnect = create<{ request: { focus: boolean } | null }>()(() => ({ request: null }));

/** The user asked how to connect an agent. */
export function showConnect(): void {
  workbench.showPanel('agent');
  useConnect.setState({ request: { focus: true } });
}

/**
 * Something waits for an agent: offer the launcher in the chat, unless an agent runs in a terminal (it may only be quiet) or
 * *(auto start)* halugraph AI starts by itself, which may not be known yet.
 */
export function offerConnect(): void {
  unlessAutoStarted(() => {
    if (!agentTerminals(useStore.getState().server?.terminals).some((t) => t.running)) useConnect.setState({ request: { focus: false } });
  });
}

/** Test helper. */
export function resetConnectForTests(): void {
  useConnect.setState({ request: null });
}
