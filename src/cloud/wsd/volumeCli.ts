/**
 * `halugraph-cloud volume` (spec §13.1, §13.5): offline volume work on the host, as root, with the user's
 * workspace stopped (an attached image is refused).
 *
 *   volume check <login> [--repair]   e2fsck -f -n (look only) or -f -y (repair) of the user's image
 *   volume shrink <login> <gb>        e2fsck -f -p, dumpe2fs -h, resize2fs, truncate — only with 10 % to spare
 *
 * Every subcommand takes `--config <cloud.yaml>` (default /etc/halugraph/cloud.yaml). The login is resolved to
 * the user's workspace number through `data_dir/users/*\/profile.json`. Exit 0 done, 1 failed, 2 usage.
 */
import type { CloudConfig } from '../contracts';
import { normalizeLogin } from '../../shared/cloudNames';
import { execRunner } from './runner';
import { createVolumeManager, GIB, VolumeError, type VolumeManager } from './volumes';

export interface VolumeCliIo {
  stdout?: (s: string) => void;
  stderr?: (s: string) => void;
  loadConfig?: (file: string) => Promise<CloudConfig>;
  /** The workspace number of a login (null when unknown). */
  seqOf?: (config: CloudConfig, login: string) => Promise<number | null>;
  volumes?: (config: CloudConfig) => VolumeManager;
  isRoot?: () => boolean;
}

const USAGE = `usage: halugraph-cloud volume check <login> [--repair] [--config <cloud.yaml>]
       halugraph-cloud volume shrink <login> <gb> [--config <cloud.yaml>]`;

async function defaultSeqOf(config: CloudConfig, login: string): Promise<number | null> {
  const mod = await import('../auth/users');
  const users = mod.createUserStore({ dataDir: config.dataDir, clock: { now: () => Date.now() } });
  return (await users.byLogin(login))?.seq ?? null;
}

export async function runVolumeCli(argv: string[], io: VolumeCliIo = {}): Promise<number> {
  const out = io.stdout ?? ((s: string) => void process.stdout.write(s));
  const err = io.stderr ?? ((s: string) => void process.stderr.write(s));
  let configPath = '/etc/halugraph/cloud.yaml';
  let repair = false;
  const pos: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--config' && argv[i + 1] !== undefined) configPath = argv[++i];
    else if (a === '--repair') repair = true;
    else if (a.startsWith('-')) {
      err(`halugraph-cloud volume: unknown option ${a}\n${USAGE}\n`);
      return 2;
    } else pos.push(a);
  }
  const [cmd, rawLogin, gbText] = pos;
  if ((cmd !== 'check' && cmd !== 'shrink') || rawLogin === undefined || (cmd === 'check' && pos.length !== 2) || (cmd === 'shrink' && (pos.length !== 3 || repair))) {
    err(`${USAGE}\n`);
    return 2;
  }
  const login = normalizeLogin(rawLogin);
  if (!login) {
    err(`halugraph-cloud volume: ${JSON.stringify(rawLogin)} is not a GitHub login\n`);
    return 2;
  }
  let gb = 0;
  if (cmd === 'shrink') {
    gb = Number(gbText);
    if (!/^[1-9]\d{0,5}$/.test(gbText ?? '')) {
      err(`halugraph-cloud volume: <gb> must be a whole number of GB\n`);
      return 2;
    }
  }
  if (!(io.isRoot ?? (() => process.getuid?.() === 0))()) {
    err('halugraph-cloud volume: run this as root on the host (the images are root 0600)\n');
    return 1;
  }
  let config: CloudConfig;
  try {
    config = await (io.loadConfig ?? (async (f: string) => (await import('../config')).loadCloudConfig(f)))(configPath);
  } catch (e) {
    err(`halugraph-cloud volume: ${(e as Error).message}\n`);
    return 1;
  }
  if (config.backend !== 'docker') {
    err('halugraph-cloud volume: only the docker backend has volume images\n');
    return 1;
  }
  const seq = await (io.seqOf ?? defaultSeqOf)(config, login);
  if (seq === null) {
    err(`halugraph-cloud volume: ${login} has never signed in (no profile)\n`);
    return 1;
  }
  const volumes = (io.volumes ?? ((c: CloudConfig) => createVolumeManager({ store: c.store, uidBase: c.docker.uidBase, runner: execRunner(), clock: { now: () => Date.now() } })))(config);
  try {
    if (cmd === 'check') {
      const r = await volumes.locked(seq, () => volumes.checkOffline(seq, repair));
      if (r.output) out(r.output + '\n');
      if (r.outcome === 'failed') {
        err(`halugraph-cloud volume: the volume of ${login} (#${seq}) has errors${repair ? ' that e2fsck could not repair' : ' — run again with --repair (workspace stopped)'}\n`);
        return 1;
      }
      out(`${login} (#${seq}): ${r.outcome === 'clean' ? 'clean' : 'repaired'}\n`);
      return 0;
    }
    await volumes.locked(seq, () => volumes.shrink(seq, gb * GIB));
    out(`${login} (#${seq}): shrunk to ${gb} GB — lower quota_gb in the ACL to match, or the next start grows it again\n`);
    return 0;
  } catch (e) {
    const hint = e instanceof VolumeError && e.code === 'volume-busy' ? ' (stop the workspace first: halugraph-cloud workspaces stop <login>)' : '';
    err(`halugraph-cloud volume: ${(e as Error).message}${hint}\n`);
    return 1;
  }
}
