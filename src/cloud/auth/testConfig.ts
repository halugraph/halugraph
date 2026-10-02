/** Test-only: a complete `CloudConfig` with the defaults of spec §13.9 (development URLs), plus overrides. */
import type { CloudConfig } from '../contracts';

export function testConfig(over: Partial<CloudConfig> = {}): CloudConfig {
  return {
    publicUrl: 'http://hlg.localhost:4100',
    previewDomain: 'hlgpv.localhost',
    previewSameSite: false,
    previewPort: 4100,
    listen: { kind: 'tcp', host: '127.0.0.1', port: 0 },
    dataDir: '/nonexistent',
    aclPath: '/nonexistent/acl.yaml',
    insecureDev: true,
    auth: 'github',
    github: {
      appId: 4242,
      appSlug: 'halugraph-test',
      clientId: 'Iv23test',
      apiUrl: 'http://127.0.0.1:9',
      webUrl: 'http://127.0.0.1:9',
      gitUrl: 'http://127.0.0.1:9',
    },
    backend: 'process',
    docker: {
      runtime: 'runc',
      subnetPool: '10.213.0.0/16',
      dns: ['1.1.1.1', '9.9.9.9'],
      slice: 'halugraph-ws.slice',
      uidBase: 2000000,
      codexSandbox: 'none',
      wsdSocket: '/run/halugraph-wsd/wsd.sock',
    },
    store: { images: '/x/images', mounts: '/x/mnt', preallocate: true, budgetGb: 600, overcommit: 2, hostMinFreeGb: 100 },
    firewall: { extraBlocked: [] },
    limits: { quotaGb: 50, cpus: 4, memoryGb: 6, pids: 2048, tmpGb: 2, maxProjects: 20, maxRunningProjects: 4, maxAttachmentMb: 50 },
    limitsMax: { quotaGb: 200, cpus: 8, memoryGb: 12, pids: 8192, maxProjects: 100, maxRunningProjects: 8 },
    capacity: { maxRunningWorkspaces: 6, maxCommittedMemoryGb: 36, minMemAvailableGb: 3, maxConcurrentJobs: 2 },
    idle: { stopAfterMin: 30, unattendedMaxH: 8 },
    sessions: { idleHours: 72, absoluteDays: 14, perUser: 20 },
    version: '0.1.0',
    ...over,
  };
}
