/**
 * Replay framing on the UI side (spec §11): the server sends the buffered output between
 * `replay start` / `replay end`. xterm answers terminal queries it finds in that output (cursor
 * position, device attributes, colour reports) through `onData` — answers to programs that asked long
 * ago, which would reach the shell as garbage input. The gate drops input from `start` until the
 * renderer has *parsed* everything written before `end` (xterm parses asynchronously, so the answers
 * can come after the `end` frame arrived): `end(drain)` hands a callback to `drain`, which the view
 * implements as `term.write('', done)`.
 */
export class ReplayGate {
  private epoch = 0;
  private active = false;

  /** True while input must be dropped. */
  get replaying(): boolean {
    return this.active;
  }

  /** A replay starts (a new one supersedes a pending end). */
  start(): void {
    this.epoch += 1;
    this.active = true;
  }

  /** The replay's last frame arrived: open the gate once `drain` reports everything written so far parsed. */
  end(drain: (done: () => void) => void): void {
    if (!this.active) return;
    const epoch = this.epoch;
    drain(() => {
      if (this.epoch === epoch) this.active = false;
    });
  }

  /** Forget any replay (the connection went away, the session ended). */
  reset(): void {
    this.epoch += 1;
    this.active = false;
  }

  /** Whether input from the renderer may go to the shell now. */
  allows(): boolean {
    return !this.active;
  }
}
