/**
 * ServerState assembly (spec §5.4) and what it includes from git: the short HEAD sha, and whether graphs, node types, atto programs or
 * `.hlg` have changes no commit has.
 *
 * Both are read from git asynchronously, so they are cached: refreshed at startup, after every save and change of the
 * project's files and on `GET /api/state`; a change emits `'change'` (→ a state broadcast).
 */
import { EventEmitter } from 'node:events';
import type { AssetInfo, CompileRecord, ConversationState, GraphChange, ProjectInfo, ServerState } from '../shared/types';
import type { AgentBridge } from './bridge';
import type { Git } from './git';

/** Short sha length shown in the status bar. */
export const SHORT_SHA = 7;

/** A value read from git, cached: `'change'` (value) after a refresh that found another one. */
class Tracker<T> extends EventEmitter {
  private inFlight: Promise<T> | null = null;
  private again = false;

  constructor(
    private value: T,
    /** Must not reject. */
    private readonly read: () => Promise<T>,
  ) {
    super();
  }

  /** The cached value. */
  get(): T {
    return this.value;
  }

  /**
   * Read again. Concurrent calls share one git call; a call made while one runs schedules exactly one
   * more, so the final value is never older than the last call. Never rejects.
   */
  refresh(): Promise<T> {
    if (this.inFlight) {
      this.again = true;
      return this.inFlight;
    }
    this.inFlight = (async () => {
      do {
        this.again = false;
        const next = await this.read();
        if (next !== this.value) {
          this.value = next;
          this.emit('change', next);
        }
      } while (this.again);
      this.inFlight = null;
      return this.value;
    })();
    return this.inFlight;
  }
}

/** The short HEAD sha: null before the first refresh, in an empty repository or without git. */
export class HeadTracker extends Tracker<string | null> {
  constructor(git: Pick<Git, 'head'>) {
    super(null, async () => (await git.head().catch(() => null))?.slice(0, SHORT_SHA) || null);
  }
}

/** *(graphs by default, spec §5.5)* Does git see a change in the graphs, the node types, the atto programs or `.hlg`? false without git. */
export class UncommittedTracker extends Tracker<boolean> {
  constructor(git: Pick<Git, 'uncommitted'>) {
    super(false, async () => (await git.uncommitted(['graphs', 'nodes', 'atto', '.hlg']).catch(() => new Set())).size > 0);
  }
}

/** The full ServerState pushed to the UI (`assets`: the asset listing, spec §12; *(tracked prompts)* `conversation`, §6.7; *(graphs by default)* `graphChanges`, `uncommitted`, §5.5 — omitted when not given). */
export function buildServerState(parts: { info: ProjectInfo; bridge: AgentBridge; compiles: { list(): CompileRecord[] }; head: string | null; assets?: AssetInfo[]; conversation?: ConversationState; graphChanges?: GraphChange[]; uncommitted?: boolean }): ServerState {
  const state: ServerState = { project: parts.info, ...parts.bridge.getState(), compiles: parts.compiles.list(), head: parts.head };
  if (parts.assets) state.assets = parts.assets;
  if (parts.conversation) state.conversation = parts.conversation;
  if (parts.graphChanges) state.graphChanges = parts.graphChanges;
  if (parts.uncommitted !== undefined) state.uncommitted = parts.uncommitted;
  return state;
}
