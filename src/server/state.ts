/**
 * ServerState assembly (spec §5.4) and the cached short HEAD sha it includes.
 *
 * `head` is read from git asynchronously, so it is cached: refreshed at startup, after every save and on
 * `GET /api/state`; a change emits `'change'` (→ a state broadcast).
 */
import { EventEmitter } from 'node:events';
import type { AssetInfo, CompileRecord, ConversationState, ProjectInfo, ServerState } from '../shared/types';
import type { AgentBridge } from './bridge';
import type { Git } from './git';

/** Short sha length shown in the status bar. */
export const SHORT_SHA = 7;

export class HeadTracker extends EventEmitter {
  private readonly git: Pick<Git, 'head'>;
  private short: string | null = null;
  private inFlight: Promise<string | null> | null = null;
  private again = false;

  constructor(git: Pick<Git, 'head'>) {
    super();
    this.git = git;
  }

  /** The cached short sha (null before the first refresh, in an empty repository or without git). */
  get(): string | null {
    return this.short;
  }

  /**
   * Re-read HEAD. Concurrent calls share one git call; a call made while one runs schedules exactly one
   * more, so the final value is never older than the last call. Never rejects.
   */
  refresh(): Promise<string | null> {
    if (this.inFlight) {
      this.again = true;
      return this.inFlight;
    }
    this.inFlight = (async () => {
      do {
        this.again = false;
        const sha = await this.git.head().catch(() => null);
        const short = sha ? sha.slice(0, SHORT_SHA) : null;
        if (short !== this.short) {
          this.short = short;
          this.emit('change', short);
        }
      } while (this.again);
      this.inFlight = null;
      return this.short;
    })();
    return this.inFlight;
  }
}

/** The full ServerState pushed to the UI (`assets`: the asset listing, spec §12; *(tracked prompts)* `conversation`, §6.7 — omitted when not given). */
export function buildServerState(parts: { info: ProjectInfo; bridge: AgentBridge; compiles: { list(): CompileRecord[] }; head: string | null; assets?: AssetInfo[]; conversation?: ConversationState }): ServerState {
  const state: ServerState = { project: parts.info, ...parts.bridge.getState(), compiles: parts.compiles.list(), head: parts.head };
  if (parts.assets) state.assets = parts.assets;
  if (parts.conversation) state.conversation = parts.conversation;
  return state;
}
