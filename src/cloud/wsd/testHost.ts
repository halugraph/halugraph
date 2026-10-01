/**
 * Test-only host simulations for wsd's tests: `fakeHost` (loop devices, mounts, image sizes behind a recording
 * command runner) and `fakeNetfilter` (iptables / ip6tables chains). Never imported by product code.
 */
import fsp from 'node:fs/promises';
import { recordingRunner, type CommandResult } from './runner';
import { GIB, MIB, type VolumeProbe } from './volumes';

/**
 * A host simulation for the executor: loop devices, mounts and the image file sizes. `gate(file, args)` may return
 * a promise a command waits for (a long e2fsck / resize2fs), `dumpe2fs` the answer of `dumpe2fs -h`.
 */
export function fakeHost(opts: { fsck?: number; directIoFails?: boolean; umountBusy?: number; freeBytes?: number; gate?: (file: string, args: readonly string[]) => Promise<void> | undefined; dumpe2fs?: string } = {}) {
  const mounted = new Set<string>();
  const loops = new Map<string, string>(); // dev → image
  let next = 3;
  let busy = opts.umountBusy ?? 0;
  const probe: VolumeProbe = {
    isMounted: async (dir) => mounted.has(dir),
    statfs: async (dir) =>
      mounted.has(dir)
        ? { bsize: 4096, blocks: 1000, bfree: 100, bavail: 100, files: 50, ffree: 10 }
        : { bsize: 4096, blocks: 1e9, bfree: (opts.freeBytes ?? 1000 * GIB) / 4096, bavail: (opts.freeBytes ?? 1000 * GIB) / 4096, files: 1e6, ffree: 1e6 },
  };
  const runner = recordingRunner(async (file, args): Promise<CommandResult | undefined> => {
    await opts.gate?.(file, args);
    const ok = (stdout = ''): CommandResult => ({ code: 0, stdout, stderr: '' });
    if (file === 'dumpe2fs' && opts.dumpe2fs !== undefined) return ok(opts.dumpe2fs);
    const size = (s: string) => (s.endsWith('G') ? Number(s.slice(0, -1)) * GIB : s.endsWith('M') ? Number(s.slice(0, -1)) * MIB : Number(s));
    if (file === 'fallocate' || file === 'truncate') {
      await fsp.truncate(args[2], size(args[1]));
      return ok();
    }
    if (file === 'e2fsck') return { code: opts.fsck ?? 0, stdout: '', stderr: '' };
    if (file === 'losetup' && args[0] === '--find') {
      if (opts.directIoFails && args.includes('--direct-io=on')) return { code: 1, stdout: '', stderr: 'direct io not supported' };
      const dev = `/dev/loop${next++}`;
      loops.set(dev, args[args.length - 1]);
      return ok(dev + '\n');
    }
    if (file === 'losetup' && args[0] === '--list') {
      const img = args[args.length - 1];
      return ok([...loops].filter(([, i]) => i === img).map(([dev]) => dev + '\n').join(''));
    }
    if (file === 'losetup' && args[0] === '-d') {
      loops.delete(args[1]);
      return ok();
    }
    if (file === 'mount') {
      mounted.add(args[5]);
      return ok();
    }
    if (file === 'umount') {
      if (busy > 0) {
        busy--;
        return { code: 32, stdout: '', stderr: 'target is busy' };
      }
      mounted.delete(args[0]);
      return ok();
    }
    return undefined;
  });
  return { probe, runner, mounted, loops };
}


/**
 * A fake netfilter: chains of rule strings per tool, `-d a,b` expanded into one rule per address (like the
 * kernel), `-S` listings, `-C` by exact (expanded) rule text. Built-in chains INPUT / FORWARD exist; DOCKER-USER
 * exists unless `noDockerUser`; an ip6tables DOCKER-USER (Docker ≥ 27 with ip6tables on) with `ip6DockerUser`.
 * `fail(tool, argv)` may answer a command instead of the fake (a failure, or a "success" that does nothing).
 */
export function fakeNetfilter(opts: { noDockerUser?: boolean; ip6DockerUser?: boolean; denied?: boolean; fail?: (tool: string, argv: readonly string[]) => CommandResult | undefined } = {}) {
  const tables: Record<string, Map<string, string[]>> = {
    iptables: new Map([
      ['INPUT', ['-A INPUT -i lo -j ACCEPT']],
      ['FORWARD', ['-A FORWARD -j DOCKER-USER']],
    ]),
    ip6tables: new Map([
      ['INPUT', []],
      ['FORWARD', opts.ip6DockerUser ? ['-A FORWARD -j DOCKER-USER'] : []],
    ]),
  };
  if (!opts.noDockerUser) tables.iptables.set('DOCKER-USER', ['-A DOCKER-USER -j RETURN']);
  if (opts.ip6DockerUser) tables.ip6tables.set('DOCKER-USER', ['-A DOCKER-USER -j RETURN']);
  const expand = (chain: string, rule: string[]): string[] => {
    const i = rule.indexOf('-d');
    if (i < 0) return [`-A ${chain} ${rule.join(' ')}`];
    return rule[i + 1].split(',').map((d) => `-A ${chain} ${[...rule.slice(0, i + 1), d, ...rule.slice(i + 2)].join(' ')}`);
  };
  const runner = recordingRunner((tool, argv): CommandResult => {
    const ok = (stdout = ''): CommandResult => ({ code: 0, stdout, stderr: '' });
    const fail = (msg: string, code = 1): CommandResult => ({ code, stdout: '', stderr: msg });
    if (opts.denied) return fail('Permission denied (you must be root)', 4);
    if (argv[0] !== '-w' || argv[1] !== '5') throw new Error(`iptables without -w 5: ${argv.join(' ')}`);
    const injected = opts.fail?.(tool, argv);
    if (injected) return injected;
    const [op, chain, ...rest] = argv.slice(2);
    const t = tables[tool];
    const rules = t.get(chain);
    switch (op) {
      case '-S':
        return rules ? ok([`-N ${chain}`, ...rules].join('\n') + '\n') : fail(`No chain/target/match by that name.`);
      case '-N':
        if (rules) return fail('Chain already exists.');
        t.set(chain, []);
        return ok();
      case '-C': {
        if (!rules) return fail('No chain', 2);
        return expand(chain, rest).every((r) => rules.includes(r)) ? ok() : fail('Bad rule (does a matching rule exist in that chain?).');
      }
      case '-A':
        if (!rules) return fail('No chain', 2);
        if (rest.includes('-j') && !['ACCEPT', 'DROP', 'RETURN'].includes(rest[rest.indexOf('-j') + 1]) && !t.has(rest[rest.indexOf('-j') + 1])) return fail('target missing', 2);
        rules.push(...expand(chain, rest));
        return ok();
      case '-I': {
        if (!rules) return fail('No chain', 2);
        const target = rest[rest.indexOf('-j') + 1];
        if (!['ACCEPT', 'DROP', 'RETURN'].includes(target) && !t.has(target)) return fail('target missing', 2);
        rules.splice(Number(rest[0]) - 1, 0, ...expand(chain, rest.slice(1)));
        return ok();
      }
      case '-D': {
        if (!rules) return fail('No chain', 2);
        if (/^\d+$/.test(rest[0]) && rest.length === 1) {
          const n = Number(rest[0]);
          if (n < 1 || n > rules.length) return fail('Index of deletion too big.');
          rules.splice(n - 1, 1);
          return ok();
        }
        const i = rules.indexOf(expand(chain, rest)[0]);
        if (i < 0) return fail('Bad rule');
        rules.splice(i, 1);
        return ok();
      }
      default:
        return fail(`unexpected ${op}`, 2);
    }
  });
  return { runner, tables };
}

