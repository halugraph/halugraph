/**
 * Test-only: a process whose user and group ids the test controls, for the root host CLI's privilege drop (D6:
 * dropping root needs root, so tests check the order of the calls and what the CLI touches before and after).
 * Never imported by library code.
 */
import type { PrivilegeOps } from './files';

export function fakePrivileges(uid = 0, onDrop: () => void = () => undefined): PrivilegeOps & { calls: string[]; dropped(): boolean } {
  let cur = uid;
  let dropped = false;
  const calls: string[] = [];
  return {
    calls,
    dropped: () => dropped,
    getuid: () => cur,
    geteuid: () => cur,
    setgroups: (g) => void calls.push(`setgroups ${g.join(',')}`),
    setgid: (g) => void calls.push(`setgid ${g}`),
    setuid: (u) => {
      calls.push(`setuid ${u}`);
      cur = u;
      dropped = true;
      onDrop();
    },
  };
}
