/**
 * Gateway in process (spec §13.1 "Backends", §13.11): the `process` backend (no isolation) refuses to run against
 * the real GitHub, without `insecure_dev`, or on a listener other than loopback TCP (a non-loopback address, a unix
 * socket) — both when cloud.yaml is parsed and when `startGateway` is handed such a configuration directly. The
 * refusal comes before the gateway listens: the port stays free and no socket file appears.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { CloudConfigError, parseCloudConfig } from '../config';
import type { CloudConfig } from '../contracts';
import { startGateway } from '../gateway/server';
import { freePort, harnessConfig } from '../testing/harness';

const skip = process.platform === 'win32';

const YAML = (apiUrl: string, extra = '', webUrl = 'http://127.0.0.1:9', gitUrl = 'http://127.0.0.1:9') => `public_url: http://hlg.localhost:8080
preview_domain: hlgpv.localhost
listen: 127.0.0.1:8080
data_dir: /tmp/hlg-never-used
acl: /tmp/hlg-never-used/acl.yaml
insecure_dev: true
backend: process
github: { app_id: 1, app_slug: halugraph, client_id: Iv1.x, api_url: ${apiUrl}, web_url: ${webUrl}, git_url: ${gitUrl} }
${extra}`;

/** Whether something accepts connections on 127.0.0.1:<port>. */
function listening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port });
    s.once('connect', () => {
      s.destroy();
      resolve(true);
    });
    s.once('error', () => resolve(false));
  });
}

describe.skipIf(skip)('the process backend refuses production settings — cloud mode is Linux-only (spec §13)', () => {
  it('refuses a GitHub that is not on this machine (api, web or git URL), insecure_dev: false and a listener other than loopback TCP in cloud.yaml', () => {
    expect(() => parseCloudConfig(YAML('http://127.0.0.1:9'))).not.toThrow();
    expect(() => parseCloudConfig(YAML('https://api.github.com'))).toThrow(/github\.api_url must be on a loopback host, not api\.github\.com/);
    expect(() => parseCloudConfig(YAML('https://api.github.com.'))).toThrow(/github\.api_url must be on a loopback host/);
    expect(() => parseCloudConfig(YAML('http://127.0.0.1:9', '', 'https://github.com'))).toThrow(/github\.web_url must be on a loopback host/);
    expect(() => parseCloudConfig(YAML('http://127.0.0.1:9', '', 'http://127.0.0.1:9', 'https://github.com'))).toThrow(/github\.git_url must be on a loopback host/);
    expect(() => parseCloudConfig(YAML('http://127.0.0.1:9').replace('insecure_dev: true', 'insecure_dev: false'))).toThrow(/insecure_dev/);
    expect(() => parseCloudConfig(YAML('http://127.0.0.1:9').replace('listen: 127.0.0.1:8080', 'listen: 0.0.0.0:8080'))).toThrow(/loopback listen/);
    expect(() => parseCloudConfig(YAML('http://127.0.0.1:9').replace('listen: 127.0.0.1:8080', 'listen: unix:/tmp/hlg-never-used/gw.sock'))).toThrow(/loopback listen/);
  });

  it('startGateway refuses such a configuration itself, before it listens (the port stays free, no socket file)', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg backend ü-'));
    try {
      const port = await freePort();
      const sock = path.join(dir, 'gw.sock');
      const good = (githubUrl = 'http://127.0.0.1:9'): CloudConfig => harnessConfig({ port, dataDir: path.join(dir, 'data'), aclPath: path.join(dir, 'acl.yaml'), githubUrl });
      const bad: [string, CloudConfig, RegExp][] = [
        ['api.github.com', good('https://api.github.com'), /github\.api_url must be on a loopback host, not api\.github\.com/],
        ['api.github.com. (a trailing dot)', good('https://api.github.com.'), /github\.api_url must be on a loopback host/],
        ['the real GitHub web login', { ...good(), github: { ...good().github, webUrl: 'https://github.com' } }, /github\.web_url must be on a loopback host/],
        ['insecure_dev: false', { ...good(), insecureDev: false }, /needs insecure_dev: true/],
        ['a non-loopback listener', { ...good(), listen: { kind: 'tcp', host: '0.0.0.0', port } }, /loopback listen/],
        ['a unix-socket listener', { ...good(), listen: { kind: 'unix', path: sock } }, /loopback listen/],
      ];
      const started: string[] = [];
      for (const [what, config, reason] of bad) {
        let error: unknown = null;
        try {
          const gw = await startGateway({ config, secrets: { githubClientSecret: 's', sessionKey: new Uint8Array(randomBytes(32)) }, uiDir: null, dashboardDir: null, log: () => {} });
          started.push(what);
          await gw.close();
        } catch (e) {
          error = e;
        }
        expect(error, what).toBeInstanceOf(CloudConfigError);
        expect((error as Error).message, what).toMatch(reason);
        expect(await listening(port), `${what}: nothing listens on the port`).toBe(false);
        expect(fs.existsSync(sock), `${what}: no socket file`).toBe(false);
      }
      expect(started).toEqual([]);
      // and the same configuration with the development settings does start (the refusals above are the rules, not a broken setup)
      const ok = await startGateway({ config: good(), secrets: { githubClientSecret: 's', sessionKey: new Uint8Array(randomBytes(32)) }, uiDir: null, dashboardDir: null, log: () => {} });
      try {
        expect(await listening(ok.port)).toBe(true);
      } finally {
        await ok.close();
      }
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
