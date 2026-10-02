import fsp from 'node:fs/promises';
import type net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { CloudConfig } from '../contracts';
import type { WsdCore } from './core';
import { adminSocketPath, WsdError } from './protocol';
import { startWsd, type RunningWsd } from './server';
import { dropToDataOwner, runVolumeCli, type VolumeCliIo } from './volumeCli';

const POSIX = process.platform !== 'win32';
const d = POSIX ? describe : describe.skip;

/** A wsd core that records the volume verbs (the rest is never called by the CLI). */
function stubCore(answer: { check?: () => unknown; shrink?: () => unknown } = {}) {
  const calls: unknown[][] = [];
  const core = {
    async volumeCheck(user: number, repair: boolean, stop?: boolean, hours?: number) {
      calls.push(['volumeCheck', user, repair, stop, ...(hours !== undefined ? [hours] : [])]);
      return (answer.check ?? (() => ({ seq: 7, outcome: 'clean', output: 'Pass 5: Checking group summary information' })))();
    },
    async volumeShrink(user: number, gb: number, stop?: boolean, hours?: number) {
      calls.push(['volumeShrink', user, gb, stop, ...(hours !== undefined ? [hours] : [])]);
      return (answer.shrink ?? (() => ({ seq: 7 })))();
    },
  } as unknown as WsdCore;
  return { core, calls };
}

d('halugraph-cloud volume (cloud mode is Linux-only (spec §13))', () => {
  let dir: string;
  let out: string;
  let err: string;
  let order: string[];
  let admin: RunningWsd | null;
  let config: CloudConfig;
  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg vol cli-'));
    out = '';
    err = '';
    order = [];
    admin = null;
    config = { backend: 'docker', dataDir: path.join(dir, 'data'), docker: { wsdSocket: path.join(dir, 'run', 'wsd.sock'), uidBase: 2000000 } } as unknown as CloudConfig;
  });
  afterEach(async () => {
    await admin?.close();
    await fsp.rm(dir, { recursive: true, force: true });
  });

  const serve = async (core: WsdCore) => {
    admin = await startWsd({ socketPath: adminSocketPath(config.docker.wsdSocket), core, scope: 'admin' });
  };
  const io = (over: Partial<VolumeCliIo> = {}): VolumeCliIo => ({
    stdout: (s) => (out += s),
    stderr: (s) => (err += s),
    isRoot: () => true,
    loadConfig: async () => config,
    loadAcl: async () => (order.push('acl'), { version: 1, users: [] }),
    dropPrivileges: async () => void order.push('drop'),
    userOf: async (_c, login) => {
      order.push('lookup');
      return login === 'skmp' ? { id: 1001, login: 'skmp' } : null;
    },
    ...over,
  });

  it('check goes to wsd on admin.sock: connected as root first, then the privileges dropped, then data_dir read', async () => {
    const s = stubCore();
    await serve(s.core);
    const connect = io().connect;
    expect(await runVolumeCli(['check', 'SKMP', '--config', '/x/cloud.yaml'], io({ connect: async (p) => (order.push(`connect ${path.basename(p)}`), (connect ?? (await import('./client')).connectWsd)(p)) }))).toBe(0);
    // the ACL (root's own file) is read as root too, before the drop
    expect(order).toEqual(['connect admin.sock', 'acl', 'drop', 'lookup']);
    expect(s.calls).toEqual([['volumeCheck', 1001, false, false]]);
    expect(out).toMatch(/Pass 5/);
    expect(out).toMatch(/skmp \(#7\): clean/);
    expect(await runVolumeCli(['check', 'skmp', '--repair', '--stop'], io())).toBe(0);
    expect(s.calls[1]).toEqual(['volumeCheck', 1001, true, true]);
  });

  it("the login's GitHub id: the ACL's id (root's file) wins over data_dir (the gateway's); a mismatch is refused before wsd is asked", async () => {
    const s = stubCore();
    await serve(s.core);
    const acl = (users: { github: string; id?: number }[]) => async () => ({ version: 1 as const, users: users.map((u) => ({ role: 'user' as const, overrides: {}, ...u })) });
    // data_dir was rewritten to point skmp at another bound user's id
    const tampered = io({ loadAcl: acl([{ github: 'SKMP', id: 1001 }]), userOf: async () => ({ id: 2002, login: 'skmp' }) });
    expect(await runVolumeCli(['shrink', 'skmp', '20', '--stop'], tampered)).toBe(1);
    expect(err).toMatch(/acl\.yaml names GitHub id 1001 for skmp, but .* 2002/);
    expect(s.calls).toEqual([]);
    // they agree: on with that id
    expect(await runVolumeCli(['check', 'skmp'], io({ loadAcl: acl([{ github: 'skmp', id: 1001 }]) }))).toBe(0);
    // no profile yet, but the ACL names the id: on with the ACL's id
    expect(await runVolumeCli(['check', 'skmp'], io({ loadAcl: acl([{ github: 'skmp', id: 1001 }]), userOf: async () => null }))).toBe(0);
    expect(s.calls).toEqual([
      ['volumeCheck', 1001, false, false],
      ['volumeCheck', 1001, false, false],
    ]);
    // the ACL names no id (or not the login, or cannot be read): data_dir's id, with a note saying so
    out = '';
    err = '';
    expect(await runVolumeCli(['check', 'skmp'], io({ loadAcl: acl([{ github: 'skmp' }]) }))).toBe(0);
    expect(err).toMatch(/acl\.yaml names no id for skmp/);
    err = '';
    expect(
      await runVolumeCli(
        ['check', 'skmp'],
        io({
          loadAcl: async () => {
            throw new Error('/etc/halugraph/acl.yaml: writable by group or others (chmod 0640)');
          },
        }),
      ),
    ).toBe(0);
    expect(err).toMatch(/could not read the ACL .*chmod 0640/);
    expect(s.calls).toHaveLength(4);
  });

  it('reads the real acl.yaml by default (the ACL module\'s checks: a regular file, not writable by others)', async () => {
    const s = stubCore();
    await serve(s.core);
    const aclPath = path.join(dir, 'acl.yaml');
    await fsp.writeFile(aclPath, 'version: 1\nusers:\n  - github: skmp\n    id: 1001\n', { mode: 0o640 });
    const withAcl = { ...config, aclPath, insecureDev: true, limitsMax: { quotaGb: 200, cpus: 8, memoryGb: 12, pids: 8192, maxProjects: 100, maxRunningProjects: 8 } } as CloudConfig;
    const { loadAcl: _skip, ...rest } = io({ loadConfig: async () => withAcl, userOf: async () => ({ id: 2002, login: 'skmp' }) });
    void _skip;
    expect(await runVolumeCli(['check', 'skmp'], rest)).toBe(1);
    expect(err).toMatch(/names GitHub id 1001 for skmp/);
    expect(s.calls).toEqual([]);
  });

  it('auth: password: the password file is parsed as one (config.auth), an entry names no id by design — no note, the profile decides (spec §13.3 Password sign-in)', async () => {
    const s = stubCore();
    await serve(s.core);
    const PW_ID = 2 ** 50 + 7;
    const aclPath = path.join(dir, 'acl.yaml');
    // a login with a hash and one without (both valid in password mode; neither has an id)
    const { hashPasswordSync } = await import('../auth/passwords');
    const hash = hashPasswordSync('a demo password', { n: 16384 });
    await fsp.writeFile(aclPath, `version: 1\nusers:\n  - login: skmp\n    password: ${hash}\n  - login: bob\n`, { mode: 0o640 });
    const pw = { ...config, auth: 'password', aclPath, insecureDev: true, limitsMax: { quotaGb: 200, cpus: 8, memoryGb: 12, pids: 8192, maxProjects: 100, maxRunningProjects: 8 } } as CloudConfig;
    const { loadAcl: _skip, ...rest } = io({ loadConfig: async () => pw, userOf: async (_c, login) => (login === 'skmp' || login === 'bob' ? { id: PW_ID, login } : null) });
    void _skip;
    expect(await runVolumeCli(['check', 'SKMP'], rest)).toBe(0);
    expect(err).not.toMatch(/could not read the ACL/);
    expect(err).not.toMatch(/names no id/);
    expect(err).not.toMatch(/GitHub/);
    expect(await runVolumeCli(['check', 'bob'], rest)).toBe(0);
    expect(err).toBe('');
    expect(s.calls).toEqual([
      ['volumeCheck', PW_ID, false, false],
      ['volumeCheck', PW_ID, false, false],
    ]);
    // a login that is not in the password file still says so (its id then comes from data_dir alone)
    expect(await runVolumeCli(['check', 'carol'], { ...rest, userOf: async () => ({ id: PW_ID + 1, login: 'carol' }) })).toBe(0);
    expect(err).toMatch(/carol is not in acl\.yaml/);
    expect(err).not.toMatch(/GitHub id/);
  });

  it('auth: password: the password file is read with its kind — one readable by others is refused as the gateway refuses it (the note says so)', async () => {
    const s = stubCore();
    await serve(s.core);
    const PW_ID = 2 ** 50 + 7;
    const aclPath = path.join(dir, 'acl.yaml');
    await fsp.writeFile(aclPath, 'version: 1\nusers:\n  - login: skmp\n');
    await fsp.chmod(aclPath, 0o644);
    const pw = { ...config, auth: 'password', aclPath, insecureDev: true, limitsMax: { quotaGb: 200, cpus: 8, memoryGb: 12, pids: 8192, maxProjects: 100, maxRunningProjects: 8 } } as CloudConfig;
    const { loadAcl: _skip, ...rest } = io({ loadConfig: async () => pw, userOf: async (_c, login) => ({ id: PW_ID, login }) });
    void _skip;
    expect(await runVolumeCli(['check', 'skmp'], rest)).toBe(0);
    expect(err).toMatch(/could not read the ACL \(.*readable by others.*chmod 0640\)/);
    // with auth: github the same 0644 file is a GitHub ACL's usual mode: read without complaint about its mode
    err = '';
    await fsp.writeFile(aclPath, 'version: 1\nusers:\n  - github: skmp\n    id: 1001\n');
    expect(await runVolumeCli(['check', 'skmp'], { ...rest, loadConfig: async () => ({ ...pw, auth: 'github' }) as CloudConfig, userOf: async () => ({ id: 1001, login: 'skmp' }) })).toBe(0);
    expect(err).toBe('');
    expect(s.calls).toEqual([
      ['volumeCheck', PW_ID, false, false],
      ['volumeCheck', 1001, false, false],
    ]);
  });

  it('auth: password: a login whose profile in data_dir is a GitHub one (id below 2^50) gets a note — it is not the password user (users rebind)', async () => {
    const s = stubCore();
    await serve(s.core);
    const aclPath = path.join(dir, 'acl.yaml');
    await fsp.writeFile(aclPath, 'version: 1\nusers:\n  - login: alice\n', { mode: 0o640 });
    const pw = { ...config, auth: 'password', aclPath, insecureDev: true, limitsMax: { quotaGb: 200, cpus: 8, memoryGb: 12, pids: 8192, maxProjects: 100, maxRunningProjects: 8 } } as CloudConfig;
    // data_dir still has the GitHub alice of before the switch (id 1001); the password entry never matches her
    const { loadAcl: _skip, ...rest } = io({ loadConfig: async () => pw, userOf: async (_c, login) => ({ id: 1001, login }) });
    void _skip;
    expect(await runVolumeCli(['check', 'alice'], rest)).toBe(0);
    expect(err).toMatch(/note: alice in data_dir is a GitHub profile \(id 1001\), not the password user.*users rebind/);
    expect(s.calls).toEqual([['volumeCheck', 1001, false, false]]);
    // a password-range profile: no note
    err = '';
    expect(await runVolumeCli(['check', 'alice'], { ...rest, userOf: async (_c, login) => ({ id: 2 ** 50 + 3, login }) })).toBe(0);
    expect(err).toBe('');
    // not in the password file and a GitHub profile: both are said
    err = '';
    expect(await runVolumeCli(['check', 'carol'], rest)).toBe(0);
    expect(err).toMatch(/carol is not in acl\.yaml/);
    expect(err).toMatch(/carol in data_dir is a GitHub profile \(id 1001\)/);
    // auth: github never says it (a GitHub profile is the normal case there)
    err = '';
    await fsp.writeFile(aclPath, 'version: 1\nusers:\n  - github: alice\n    id: 1001\n');
    expect(await runVolumeCli(['check', 'alice'], { ...rest, loadConfig: async () => ({ ...pw, auth: 'github' }) as CloudConfig })).toBe(0);
    expect(err).toBe('');
  });

  it('auth: github still parses the ACL as a GitHub one: a password file is reported as unreadable (and the note says so)', async () => {
    const s = stubCore();
    await serve(s.core);
    const aclPath = path.join(dir, 'acl.yaml');
    await fsp.writeFile(aclPath, 'version: 1\nusers:\n  - login: skmp\n', { mode: 0o640 });
    const gh = { ...config, auth: 'github', aclPath, insecureDev: true, limitsMax: { quotaGb: 200, cpus: 8, memoryGb: 12, pids: 8192, maxProjects: 100, maxRunningProjects: 8 } } as CloudConfig;
    const { loadAcl: _skip, ...rest } = io({ loadConfig: async () => gh });
    void _skip;
    expect(await runVolumeCli(['check', 'skmp'], rest)).toBe(0);
    expect(err).toMatch(/could not read the ACL/);
    expect(s.calls).toEqual([['volumeCheck', 1001, false, false]]);
  });

  it('check: errors found → exit 1 with the next step', async () => {
    await serve(stubCore({ check: () => ({ seq: 7, outcome: 'failed', output: 'Inode 12 has illegal blocks' }) }).core);
    expect(await runVolumeCli(['check', 'skmp'], io())).toBe(1);
    expect(err).toMatch(/--repair/);
    expect(out).toMatch(/illegal blocks/);
  });

  it('shrink goes to wsd too; its refusals reach the operator with a hint', async () => {
    const s = stubCore({ shrink: () => Promise.reject(new WsdError('failed', 'the volume is already 20 GB; shrink only makes it smaller')) });
    await serve(s.core);
    expect(await runVolumeCli(['shrink', 'skmp', '20'], io())).toBe(1);
    expect(err).toMatch(/smaller/);
    expect(s.calls).toEqual([['volumeShrink', 1001, 20, false]]);
    // under maintenance / running → busy, with the way out
    const busy = stubCore({ check: () => Promise.reject(new WsdError('busy', 'the workspace (number 7) is running; stop it first')) });
    await admin!.close();
    await serve(busy.core);
    err = '';
    expect(await runVolumeCli(['check', 'skmp'], io())).toBe(1);
    expect(err).toMatch(/running/);
    expect(err).toMatch(/--stop/);
    // a successful shrink names the next step
    const ok = stubCore();
    await admin!.close();
    await serve(ok.core);
    expect(await runVolumeCli(['shrink', 'skmp', '20', '--stop'], io())).toBe(0);
    expect(ok.calls).toEqual([['volumeShrink', 1001, 20, true]]);
    expect(out).toMatch(/quota_gb/);
  });

  it('--timeout <n>h: the bound of each long command (e2fsck -f -y / resize2fs) for this run, 1–168 h', async () => {
    const s = stubCore();
    await serve(s.core);
    expect(await runVolumeCli(['check', 'skmp', '--repair', '--timeout', '48h'], io())).toBe(0);
    expect(await runVolumeCli(['shrink', 'skmp', '20', '--timeout', '6h', '--stop'], io())).toBe(0);
    expect(s.calls).toEqual([
      ['volumeCheck', 1001, true, false, 48],
      ['volumeShrink', 1001, 20, true, 6],
    ]);
    expect(out).toMatch(/48 h/);
    for (const bad of ['0h', '169h', '48', '1.5h', 'h', '-3h', '48m']) {
      expect(await runVolumeCli(['check', 'skmp', '--repair', '--timeout', bad], io()), bad).toBe(2);
    }
    expect(await runVolumeCli(['check', 'skmp', '--timeout'], io())).toBe(2);
    expect(s.calls).toHaveLength(2);
  });

  it('"maintenance" (another volume verb holds this workspace) and "wsd is stopping" reach the operator with their own hint', async () => {
    const m = stubCore({ check: () => Promise.reject(new WsdError('maintenance', 'workspace 7 is under maintenance already')) });
    await serve(m.core);
    expect(await runVolumeCli(['check', 'skmp'], io())).toBe(1);
    expect(err).toMatch(/under maintenance already .*try again when it is done/);
    await admin!.close();
    await serve(stubCore({ shrink: () => Promise.reject(new WsdError('busy', 'wsd is stopping; run it again once wsd is back (systemctl status halugraph-wsd)')) }).core);
    err = '';
    expect(await runVolumeCli(['shrink', 'skmp', '20'], io())).toBe(1);
    expect(err).toMatch(/stopping/);
    expect(err).not.toMatch(/--stop|try again when it is done/);
  });

  it('wsd not running, an unknown login, non-root, a process backend and bad usage', async () => {
    expect(await runVolumeCli(['check', 'skmp'], io())).toBe(1);
    expect(err).toMatch(/halugraph-wsd/);
    await serve(stubCore().core);
    expect(await runVolumeCli(['check', 'nobody-here'], io())).toBe(1);
    expect(err).toMatch(/never signed in/);
    expect(await runVolumeCli(['check', 'skmp'], io({ isRoot: () => false }))).toBe(1);
    expect(await runVolumeCli(['check', 'skmp'], io({ loadConfig: async () => ({ ...config, backend: 'process' }) as CloudConfig }))).toBe(1);
    expect(err).toMatch(/docker backend/);
    for (const bad of [[], ['check'], ['grow', 'skmp'], ['check', 'skmp', 'extra'], ['shrink', 'skmp'], ['shrink', 'skmp', '1.5'], ['shrink', 'skmp', '0'], ['shrink', 'skmp', '10', '--repair'], ['check', '../etc'], ['check', 'skmp', '--force']]) {
      expect(await runVolumeCli(bad, io()), JSON.stringify(bad)).toBe(2);
    }
  });

  it('a privilege drop that fails stops before data_dir is read and before wsd is asked', async () => {
    const s = stubCore();
    await serve(s.core);
    let conn: net.Socket | null = null;
    const { connectWsd } = await import('./client');
    expect(
      await runVolumeCli(
        ['check', 'skmp'],
        io({
          connect: async (p) => (conn = await connectWsd(p)),
          dropPrivileges: async () => {
            throw new Error('setuid: EPERM');
          },
        }),
      ),
    ).toBe(1);
    expect(err).toMatch(/EPERM/);
    expect(order).toEqual(['acl']); // root's own file, read before the drop like cloud.yaml; data_dir never
    expect(s.calls).toEqual([]);
    expect(conn!.destroyed).toBe(true);
  });
});

describe('dropToDataOwner (D6: the root CLI reads data_dir as its owner)', () => {
  const fakeProc = () => {
    const calls: string[] = [];
    let uid = 0;
    return {
      calls,
      setgroups: (g: number[]) => void calls.push(`setgroups ${g.join(',')}`),
      setgid: (g: number) => void calls.push(`setgid ${g}`),
      setuid: (u: number) => {
        calls.push(`setuid ${u}`);
        uid = u;
      },
      getuid: () => uid,
    };
  };

  it.skipIf(!POSIX)('setgroups, setgid, then setuid to the folder owner — in that order (POSIX ids)', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-drop-'));
    try {
      const st = await fsp.stat(dir);
      const p = fakeProc();
      if (st.uid === 0) {
        expect(await dropToDataOwner(dir, p)).toBeNull(); // root's own folder: nothing to drop to
        expect(p.calls).toEqual([]);
      } else {
        expect(await dropToDataOwner(dir, p)).toEqual({ uid: st.uid, gid: st.gid });
        expect(p.calls).toEqual([`setgroups ${st.gid}`, `setgid ${st.gid}`, `setuid ${st.uid}`]);
      }
      // a symbolic link in place of data_dir is never followed
      const link = path.join(os.tmpdir(), `hlg-drop-link-${path.basename(dir)}`);
      await fsp.symlink(dir, link);
      try {
        await expect(dropToDataOwner(link, fakeProc())).rejects.toThrow(/symbolic link|not a directory/);
      } finally {
        await fsp.rm(link, { force: true });
      }
      await expect(dropToDataOwner(path.join(dir, 'none'), fakeProc())).rejects.toThrow();
      // a setuid that did not take is an error
      const stuck = { ...fakeProc(), setuid: () => undefined, getuid: () => 0 };
      if (st.uid !== 0) await expect(dropToDataOwner(dir, stuck)).rejects.toThrow(/still/);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});
