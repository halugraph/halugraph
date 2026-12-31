/**
 * One check of a program, in the two steps of the check worker (docs/spec.md §15.3): `readShape` comes at once, `findTypes` can take
 * long. The core counts its limits and not the time, so whoever calls `findTypes` has to be able to end it from outside.
 */
import { check } from './core/check';
import { parse } from './core/syntax';
import { report } from './core/report';
import { seenLater, typeChanges } from './changes';
import { cutReport } from './cut';
import { assignKeys } from './keys';
import { shapeOf } from './shape';
import type { AttoAnswer, AttoRequest, AttoShape } from './contract';

/** `run` is in every new key, so no key ever stands for two things in one page. */
export function readShape(req: Pick<AttoRequest, 'run' | 'text' | 'last' | 'seen'>): AttoShape {
  return assignKeys(shapeOf(req.text), req.last?.shape ?? null, req.run === 1 ? 'k' : `k${req.run}_`, req.seen?.shape ?? null);
}

export function findTypes(req: Pick<AttoRequest, 'run' | 'version' | 'text' | 'seen'>, shape: AttoShape): Extract<AttoAnswer, { kind: 'report' }> {
  const found = cutReport(report(check(parse(req.text))), shape);
  const seen = req.seen;
  const now = { shape, report: found };
  const old = seen?.report && { ...seen, report: seen.report };
  const changed = old ? { ...typeChanges(old, now), later: seenLater(old, now, req.version) } : { changes: [], moreChanges: 0 };
  return { run: req.run, kind: 'report', report: found, ...changed };
}
