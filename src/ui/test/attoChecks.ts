import type { Check, CheckClient } from '../editors/atto/checkClient';
import { answer } from '../editors/atto/checkWorker';

/** Stands for the check worker: runs the real checker when the test says so, or at once with `atOnce`. */
export class Checks implements CheckClient {
  waiting = new Map<string, Check>();
  runs = 0;
  constructor(private atOnce = false) {}
  check(file: string, c: Check) {
    this.waiting.set(file, c);
    if (this.atOnce) this.run(file);
  }
  cancel(file: string) {
    this.waiting.delete(file);
  }
  reorder() {}
  /** `upTo` 'shape': the types are not found yet. Returns the text that was checked. */
  run(file: string, upTo: 'shape' | 'report' = 'report'): string {
    const c = this.waiting.get(file)!;
    const req = structuredClone({ run: ++this.runs, ...c.request() });
    answer(req, (a) => {
      if (a.kind === 'failed') throw new Error(a.message);
      if (a.kind === 'shape' || upTo === 'report') c.onAnswer(structuredClone(a));
    });
    if (upTo === 'report') this.waiting.delete(file);
    return req.text;
  }
}
