/**
 * Test-only helper (never imported by the server or the CLI): a local socket address for tests that
 * listen on "the agent socket" transport themselves — a unix socket file in `dir` on POSIX, a unique
 * named pipe on Windows (spec §10; Windows cannot listen on a file path: EACCES).
 */
import path from 'node:path';
import { PIPE_PREFIX } from './platform';

let counter = 0;

/** `<dir>/<name>` on POSIX; `\\.\pipe\halugraph-test-<pid>-<n>-<name>` on Windows (unique per process). */
export function testSocketPath(dir: string, name: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') return `${PIPE_PREFIX}halugraph-test-${process.pid}-${++counter}-${name}`;
  return path.join(dir, name);
}
