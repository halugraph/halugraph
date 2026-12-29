/**
 * *(chat first, spec §7.5)* The message that waited for an AI when halugraph was stopped: requests live in memory, the stored
 * conversation does not. Nothing here claims that no AI read it, only that none answered.
 */
import type { ConversationEntry } from '../../../shared/conversation';
import type { ServerState } from '../../../shared/types';
import { useStore } from '../../state/store';
import { useStoredConversation } from './storedConversation';

/** The server keeps this many log lines (`MAX_LOG` of src/server/bridge.ts): in a full log an old one may be missing. */
const FULL_LOG = 500;

/**
 * The user's last stored message when it is from an earlier run of halugraph and nothing followed it: no answer, no build,
 * no newer message, and no AI was here in this run. Else null.
 */
export function lostMessage(entries: readonly ConversationEntry[], server: ServerState | null): ConversationEntry | null {
  const last = entries.at(-1);
  if (!server || last?.from !== 'user' || last.origin !== undefined) return null;
  if (server.agent.connected || server.agent.lastSeen !== undefined) return null;
  if (server.log.length >= FULL_LOG || server.log.some((l) => l.source === 'user')) return null;
  return server.compiles.some((c) => c.requestedAt > last.at) ? null : last;
}

export function useLostMessage(): ConversationEntry | null {
  const entries = useStoredConversation((s) => s.entries);
  return useStore((s) => (s.server?.conversation?.choice === 'on' ? lostMessage(entries, s.server) : null));
}
