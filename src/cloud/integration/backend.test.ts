/**
 * Gateway in process (spec §13.1 "Backends", §13.11): the `process` backend (no isolation) refuses to run against
 * the real GitHub, without `insecure_dev`, or on a non-loopback listener — both when cloud.yaml is parsed and when
 * a gateway is started with such a configuration directly.
 */
import { randomBytes } from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseCloudConfig } from '../config';
import { startGateway } from '../gateway/server';
import { harnessConfig } from '../testing/harness';
import type { CloudConfig } from '../contracts';

const skip = process.platform === 'win32';

const YAML = (apiUrl: string, extra = '') => `public_url: http://hlg.localhost:8080
preview_domain: hlgpv.localhost
listen: 127.0.0.1:8080
data_dir: /tmp/hlg-never-used
acl: /tmp/hlg-never-used/acl.yaml
insecure_dev: true
backend: process
github: { app_id: 1, app_slug: halugraph, client_id: Iv1.x, api_url: ${apiUrl}, web_url: https://github.com, git_url: https://github.com }
${extra}`;

describe.skipIf(skip)('the process backend refuses production settings — cloud mode is Linux-only (spec §13)', () => {
  it('refuses https://api.github.com in cloud.yaml', () => {
    expect(() => parseCloudConfig(YAML('http://127.0.0.1:9'))).not.toThrow();
    expect(() => parseCloudConfig(YAML('https://api.github.com'))).toThrow(/api\.github\.com|fake GitHub|process/);
    expect(() => parseCloudConfig(YAML('http://127.0.0.1:9').replace('insecure_dev: true', 'insecure_dev: false'))).toThrow(/insecure_dev/);
  });

  it('refuses to start a gateway with such a configuration (nothing listens)', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg backend ü-'));
    try {
      const bad: CloudConfig[] = [
        harnessConfig({ port: 0, dataDir: dir, aclPath: path.join(dir, 'acl.yaml'), githubUrl: 'https://api.github.com' }),
        { ...harnessConfig({ port: 0, dataDir: dir, aclPath: path.join(dir, 'acl.yaml'), githubUrl: 'http://127.0.0.1:9' }), insecureDev: false },
        { ...harnessConfig({ port: 0, dataDir: dir, aclPath: path.join(dir, 'acl.yaml'), githubUrl: 'http://127.0.0.1:9' }), listen: { kind: 'tcp', host: '0.0.0.0', port: 0 } },
      ];
      const started: string[] = [];
      for (const [i, config] of bad.entries()) {
        try {
          const gw = await startGateway({ config, secrets: { githubClientSecret: 's', sessionKey: new Uint8Array(randomBytes(32)) } });
          started.push(['api.github.com', 'insecure_dev: false', 'non-loopback listener'][i]);
          await gw.close();
        } catch {
          // refused, as it should be
        }
      }
      expect(started).toEqual([]);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});
