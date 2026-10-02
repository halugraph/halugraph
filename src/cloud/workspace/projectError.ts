/**
 * The supervisor's refusals (spec §13.1, §13.8): an HTTP status, a machine code and a hint, answered as
 * `{error, hint?, code?}`. A leaf module: projects.ts (which re-exports it), gitOps.ts and templates.ts use it.
 */
import type { SupervisorErrorCode } from './protocol';

/** A refusal with an HTTP status (400 bad input, 404 missing, 409 wrong state, 413 / 422 / 502 / 504 / 507 templates). */
export class ProjectError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: SupervisorErrorCode | 'not-a-project',
    readonly hint?: string,
  ) {
    super(message);
    this.name = 'ProjectError';
  }
}
