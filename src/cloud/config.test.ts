import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AI_DEFAULT_MODEL, priceFor } from '../shared/halugraphAi';
import { makeRng } from '../shared/testHelpers';
import { HALUGRAPH_VERSION } from '../shared/version';
import { DEFAULT_DOWNLOAD_GB_PER_DAY, MAX_DOWNLOAD_GB_PER_DAY, MAX_ZIP_UPLOAD_MB } from '../shared/zipRules';
import {
  AI_LIMITS,
  aiConfig,
  aiPrice,
  CloudConfigError,
  cloudConfigProblem,
  downloadBytesPerDay,
  INERT_GITHUB,
  isLoopbackHost,
  loadCloudConfig,
  loadGatewaySecrets,
  parseCloudConfig,
  publishConfig,
  releaseName,
  resolveListenPort,
  sameSite,
  SIGNUP_AUTH_PROBLEM,
  signupConfig,
  zipUploadMaxBytes,
} from './config';
import type { AiConfig, CloudConfig } from './contracts';

const MIN = `
public_url: https://halugraph.com
preview_domain: halugraph-preview.com
github: { app_id: 123456, app_slug: halugraph, client_id: Iv23abc }
`;

const DEV = `
public_url: http://hlg.localhost:0
preview_domain: hlgpv.localhost
preview_port: 0
listen: 127.0.0.1:0
insecure_dev: true
backend: process
data_dir: /tmp/hlg data ü
acl: /tmp/hlg data ü/acl.yaml
github: { app_id: 1, app_slug: halugraph-dev, client_id: dev, api_url: 'http://127.0.0.1:9999/api', web_url: 'http://127.0.0.1:9999', git_url: 'http://127.0.0.1:9999' }
`;

function parse(text: string): CloudConfig {
  return parseCloudConfig(text, { version: '0.1.0' });
}

function refusal(text: string): string {
  try {
    parse(text);
  } catch (e) {
    expect(e).toBeInstanceOf(CloudConfigError);
    return (e as Error).message;
  }
  throw new Error('expected a CloudConfigError');
}

describe('parseCloudConfig (spec §13.9)', () => {
  it('fills every default of §13.9 around the required keys', () => {
    const c = parse(MIN);
    expect(c).toEqual({
      signup: null,
      publicUrl: 'https://halugraph.com',
      previewDomain: 'halugraph-preview.com',
      previewSameSite: false,
      previewPort: null,
      listen: { kind: 'systemd' },
      dataDir: '/var/lib/halugraph',
      aclPath: '/etc/halugraph/acl.yaml',
      insecureDev: false,
      auth: 'github',
      github: { appId: 123456, appSlug: 'halugraph', clientId: 'Iv23abc', apiUrl: 'https://api.github.com', webUrl: 'https://github.com', gitUrl: 'https://github.com' },
      backend: 'docker',
      docker: { runtime: 'runc', subnetPool: '10.213.0.0/16', dns: ['1.1.1.1', '9.9.9.9'], slice: 'halugraph-ws.slice', uidBase: 2000000, codexSandbox: 'none', wsdSocket: '/run/halugraph-wsd/wsd.sock' },
      store: { images: '/var/lib/halugraph-store/images', mounts: '/srv/halugraph/mnt', preallocate: true, budgetGb: 600, overcommit: 2, hostMinFreeGb: 100 },
      firewall: { extraBlocked: [], extraBlockedHosts: [] },
      // no network caps unless cloud.yaml sets them; limits_max bounds them (and the ACL's overrides)
      limits: { quotaGb: 50, cpus: 4, memoryGb: 6, pids: 2048, tmpGb: 2, maxProjects: 20, maxRunningProjects: 4, maxAttachmentMb: 50 },
      limitsMax: { quotaGb: 200, cpus: 8, memoryGb: 12, pids: 8192, maxProjects: 100, maxRunningProjects: 8, netDownMbit: 1000, netUpMbit: 500 },
      capacity: { maxRunningWorkspaces: 6, maxCommittedMemoryGb: 36, minMemAvailableGb: 3, maxConcurrentJobs: 2 },
      idle: { stopAfterMin: 30, unattendedMaxH: 8 },
      sessions: { idleHours: 72, absoluteDays: 14, perUser: 20 },
      projectTemplates: [],
      publish: null,
      // (spec §13.17) no ai: → halugraph AI off
      ai: null,
      version: '0.1.0',
    });
  });

  it('reads the full example of §13.9 (snake_case → CloudConfig)', () => {
    const c = parse(`
public_url: https://halugraph.com/
preview_domain: Halugraph-Preview.com
preview_same_site: false
listen: unix:/run/halugraph/gateway.sock
data_dir: /var/lib/halugraph
acl: /etc/halugraph/acl.yaml
github: { app_id: 123456, app_slug: halugraph, client_id: Iv23x, api_url: https://api.github.com,
          web_url: https://github.com, git_url: https://github.com }
backend: docker
docker: { runtime: runsc, subnet_pool: 10.213.0.0/16, dns: [1.1.1.1, 9.9.9.9], slice: halugraph-ws.slice,
          uid_base: 2000000, codex_sandbox: native, wsd_socket: /run/x/wsd.sock }
store: { images: /var/lib/halugraph-store/images, mounts: /srv/halugraph/mnt, preallocate: false,
         budget_gb: 600, overcommit: 1.5, host_min_free_gb: 100 }
firewall: { extra_blocked: [203.0.113.7, 198.51.100.0/24] }
limits:     { quota_gb: 50, cpus: 4, memory_gb: 6, pids: 2048, tmp_gb: 2, max_projects: 20,
              max_running_projects: 4, max_attachment_mb: 95 }
limits_max: { quota_gb: 200, cpus: 8, memory_gb: 12, pids: 8192, max_projects: 100, max_running_projects: 8 }
capacity:   { max_running_workspaces: 6, max_committed_memory_gb: 36, min_mem_available_gb: 3,
              max_concurrent_jobs: 2 }
idle:       { stop_after_min: 30, unattended_max_h: 8 }
sessions:   { idle_hours: 72, absolute_days: 14, per_user: 20 }
`);
    expect(c.publicUrl).toBe('https://halugraph.com');
    expect(c.previewDomain).toBe('halugraph-preview.com');
    expect(c.listen).toEqual({ kind: 'unix', path: '/run/halugraph/gateway.sock' });
    expect(c.docker).toMatchObject({ runtime: 'runsc', codexSandbox: 'native', wsdSocket: '/run/x/wsd.sock' });
    expect(c.store).toMatchObject({ preallocate: false, overcommit: 1.5 });
    expect(c.firewall.extraBlocked).toEqual(['203.0.113.7', '198.51.100.0/24']);
    expect(c.limits.maxAttachmentMb).toBe(95);
  });

  it('reads a development configuration (process backend, http, port 0, paths with spaces and unicode)', () => {
    const c = parse(DEV);
    expect(c).toMatchObject({
      publicUrl: 'http://hlg.localhost:0',
      previewDomain: 'hlgpv.localhost',
      previewPort: 0,
      listen: { kind: 'tcp', host: '127.0.0.1', port: 0 },
      insecureDev: true,
      backend: 'process',
      dataDir: '/tmp/hlg data ü',
      aclPath: '/tmp/hlg data ü/acl.yaml',
    });
    expect(c.github.apiUrl).toBe('http://127.0.0.1:9999/api');
  });

  it.each([
    ['', /public_url/],
    ['- a\n- b', /mapping/],
    ['just text', /mapping/],
    ['public_url: [', /YAML/],
    [`${MIN}\npublic_url: https://x.com`, /YAML.*(duplicate|unique)/i],
    [`${MIN}\nunknown_key: 1`, /unknown key "unknown_key"/],
    [`${MIN}\nlimits: { quota_gbb: 1 }`, /unknown key "limits\.quota_gbb"/],
    [MIN.replace('client_id: Iv23abc', 'client_id: Iv23abc, secret: x'), /unknown key "github\.secret"/],
    [`${MIN.replace('preview_domain: halugraph-preview.com', '')}`, /preview_domain/],
    [`${MIN.replace('app_id: 123456, ', '')}`, /github\.app_id/],
    [`${MIN}\nlimits: { max_attachment_mb: 96 }`, /max_attachment_mb.*95/],
    [`${MIN}\nlimits: { max_attachment_mb: 0 }`, /max_attachment_mb/],
    [`${MIN}\nlimits: { quota_gb: 300 }`, /limits\.quota_gb.*limits_max/],
    [`${MIN}\nlimits: { memory_gb: 13 }`, /limits\.memory_gb.*limits_max/],
    [`${MIN}\nlimits: { quota_gb: 1.5 }`, /limits\.quota_gb.*whole number/],
    [`${MIN}\nlimits: { quota_gb: "50" }`, /limits\.quota_gb.*number/],
    [`${MIN}\nlimits: { quota_gb: -1 }`, /limits\.quota_gb/],
    [`${MIN}\nlimits: 5`, /limits.*mapping/],
    [`${MIN}\npreview_same_site: yes`, /preview_same_site.*true or false/],
    [`${MIN}\nbackend: kubernetes`, /backend/],
    [`${MIN}\ndocker: { runtime: nvidia }`, /docker\.runtime/],
    [`${MIN}\ndocker: { dns: [not-an-ip] }`, /docker\.dns/],
    [`${MIN}\ndocker: { subnet_pool: 10.0.0.0/30 }`, /docker\.subnet_pool/],
    [`${MIN}\ndocker: { uid_base: 0 }`, /docker\.uid_base/],
    [`${MIN}\nfirewall: { extra_blocked: [example.com] }`, /firewall\.extra_blocked/],
    [`${MIN}\ndata_dir: relative/dir`, /data_dir.*absolute/],
    [`${MIN}\nacl: "/etc/a\\u0000b"`, /acl/],
    [`${MIN}\nlisten: 0.0.0.0`, /listen/],
    [`${MIN}\nlisten: "127.0.0.1:70000"`, /listen/],
    [`${MIN}\nlisten: unix:relative.sock`, /listen/],
    [MIN.replace('https://halugraph.com', 'http://halugraph.com'), /http.*insecure_dev/],
    [MIN.replace('https://halugraph.com', 'https://halugraph.com/sub/'), /public_url/],
    [MIN.replace('https://halugraph.com', 'https://user:pw@halugraph.com'), /public_url/],
    [MIN.replace('https://halugraph.com', 'https://halugraph.com/?x=1'), /public_url/],
    [MIN.replace('https://halugraph.com', 'ftp://halugraph.com'), /public_url/],
    [MIN.replace('halugraph-preview.com', 'preview.halugraph.com'), /preview_same_site/],
    [MIN.replace('halugraph-preview.com', 'halugraph.com'), /preview_same_site/],
    [MIN.replace('halugraph-preview.com', 'bad_domain!.com'), /preview_domain/],
    [MIN.replace('halugraph-preview.com', 'preview.com:8080'), /preview_domain/],
    [`${MIN}\nbackend: process`, /process.*insecure_dev/],
    [DEV.replace('listen: 127.0.0.1:0', 'listen: 0.0.0.0:8080'), /process.*loopback/],
    [DEV.replace('listen: 127.0.0.1:0', 'listen: systemd'), /process.*loopback/],
    [DEV.replace("api_url: 'http://127.0.0.1:9999/api'", 'api_url: https://api.github.com'), /process.*api\.github\.com/],
    [DEV.replace("api_url: 'http://127.0.0.1:9999/api'", 'api_url: HTTPS://API.GitHub.com/'), /process.*api\.github\.com/],
    [DEV.replace('insecure_dev: true', 'insecure_dev: false'), /insecure_dev/],
    // the process backend talks only to a fake GitHub on this machine: loopback hosts, not a deny list of one name
    [DEV.replace("api_url: 'http://127.0.0.1:9999/api'", "api_url: 'https://api.github.com./'"), /process.*github\.api_url.*loopback/],
    [DEV.replace("api_url: 'http://127.0.0.1:9999/api'", "api_url: 'https://140.82.112.6'"), /process.*github\.api_url.*loopback/],
    [DEV.replace("web_url: 'http://127.0.0.1:9999'", "web_url: 'https://github.com'"), /process.*github\.web_url.*loopback/],
    [DEV.replace("git_url: 'http://127.0.0.1:9999'", "git_url: 'https://github.com'"), /process.*github\.git_url.*loopback/],
    [DEV.replace("web_url: 'http://127.0.0.1:9999'", "web_url: 'http://localhost.evil.example'"), /process.*github\.web_url.*loopback/],
    // insecure_dev relaxes the ACL owner, http and the secrets: never with real isolation in production
    [`${MIN}\ninsecure_dev: true`, /insecure_dev.*backend: docker/],
    [MIN.replace('client_id: Iv23abc', 'client_id: "a b"'), /github\.client_id/],
    [MIN.replace('app_slug: halugraph', 'app_slug: "../x"'), /github\.app_slug/],
    [`${MIN}\nidle: { stop_after_min: 0 }`, /idle\.stop_after_min/],
    [`${MIN}\nstore: { overcommit: 0.5 }`, /store\.overcommit/],
    [`${MIN}\npreview_port: 0`, /preview_port/],
    ['a: &x [*x]', /.+/],
  ])('refuses %j', (text, message) => {
    expect(refusal(text)).toMatch(message);
  });

  it.each(['http://localhost:9', 'http://127.0.0.2:9', 'http://[::1]:9', 'http://github.localhost:9', 'http://LOCALHOST.:9'])('the process backend accepts a fake GitHub on %s', (url) => {
    const c = parse(DEV.replace("api_url: 'http://127.0.0.1:9999/api'", `api_url: '${url}'`).replace("web_url: 'http://127.0.0.1:9999'", `web_url: '${url}'`).replace("git_url: 'http://127.0.0.1:9999'", `git_url: '${url}'`));
    expect(c.backend).toBe('process');
  });

  it('isLoopbackHost: loopback names and addresses only (a trailing dot, brackets and case do not matter)', () => {
    for (const h of ['localhost', 'LOCALHOST', 'localhost.', 'gh.localhost', '127.0.0.1', '127.255.0.9', '::1', '[::1]']) expect([h, isLoopbackHost(h)]).toEqual([h, true]);
    for (const h of ['api.github.com', 'api.github.com.', 'localhost.evil.example', '128.0.0.1', '10.0.0.1', '::2', '0.0.0.0', '', 'localhostx']) expect([h, isLoopbackHost(h)]).toEqual([h, false]);
  });

  it('accepts a same-site preview domain only with preview_same_site: true', () => {
    const c = parse(`${MIN.replace('halugraph-preview.com', 'preview.halugraph.com')}\npreview_same_site: true`);
    expect(c.previewSameSite).toBe(true);
  });

  it('expands an alias bomb only to a bounded size', () => {
    const bomb = ['public_url: https://halugraph.com', 'a: &a [x, x, x, x, x, x, x, x, x, x]'];
    for (let i = 1; i < 12; i++) bomb.push(`${String.fromCharCode(97 + i)}: &${String.fromCharCode(97 + i)} [*${String.fromCharCode(96 + i)}, *${String.fromCharCode(96 + i)}, *${String.fromCharCode(96 + i)}, *${String.fromCharCode(96 + i)}, *${String.fromCharCode(96 + i)}, *${String.fromCharCode(96 + i)}, *${String.fromCharCode(96 + i)}, *${String.fromCharCode(96 + i)}, *${String.fromCharCode(96 + i)}, *${String.fromCharCode(96 + i)}]`);
    expect(() => parse(bomb.join('\n'))).toThrow(CloudConfigError);
  });
});

const PW = `
public_url: https://halugraph.com
preview_domain: halugraph-preview.com
auth: password
`;

const PW_DEV = `
public_url: http://hlg.localhost:0
preview_domain: hlgpv.localhost
preview_port: 0
listen: 127.0.0.1:0
insecure_dev: true
backend: process
auth: password
`;

describe('auth: password (spec §13.3 Password sign-in, §13.9)', () => {
  it('auth defaults to github, which needs the github: block', () => {
    expect(parse(MIN).auth).toBe('github');
    expect(parse(`${MIN}\nauth: github`).auth).toBe('github');
    expect(refusal('public_url: https://halugraph.com\npreview_domain: halugraph-preview.com\n')).toMatch(/github\.app_slug.*required/);
  });

  it('auth: password needs no github: block; it is filled with inert defaults on .invalid (never resolves, RFC 2606)', () => {
    const c = parse(PW);
    expect(c.auth).toBe('password');
    expect(c.github).toEqual(INERT_GITHUB);
    for (const u of [c.github.apiUrl, c.github.webUrl, c.github.gitUrl]) expect(new URL(u).hostname).toMatch(/\.invalid$/);
    expect(cloudConfigProblem(c)).toBeNull();
  });

  it('auth: password with the process backend needs no fake GitHub (nothing talks to GitHub)', () => {
    const c = parse(PW_DEV);
    expect(c).toMatchObject({ auth: 'password', backend: 'process', insecureDev: true, github: INERT_GITHUB });
    expect(cloudConfigProblem(c)).toBeNull();
  });

  it('a github: block next to auth: password is still read and checked (switching back needs no edit)', () => {
    const c = parse(`${PW}\ngithub: { app_id: 123456, app_slug: halugraph, client_id: Iv23abc }`);
    expect(c.github).toMatchObject({ appId: 123456, appSlug: 'halugraph', clientId: 'Iv23abc' });
    expect(refusal(`${PW}\ngithub: { app_id: 1, app_slug: "../x", client_id: c }`)).toMatch(/github\.app_slug/);
    expect(refusal(`${PW}\ngithub: { app_id: 1, app_slug: x, client_id: c, bogus: 1 }`)).toMatch(/unknown key "github\.bogus"/);
  });

  it('the process backend still refuses a given github: block that names a real GitHub (only the inert one is exempt)', () => {
    expect(refusal(`${PW_DEV}\ngithub: { app_id: 1, app_slug: x, client_id: c, api_url: https://api.github.com, web_url: 'http://127.0.0.1:9', git_url: 'http://127.0.0.1:9' }`)).toMatch(
      /process.*github\.api_url.*loopback/,
    );
    const c = parse(PW_DEV);
    expect(cloudConfigProblem({ ...c, github: { ...c.github, apiUrl: 'https://api.github.com' } })).toMatch(/github\.api_url.*loopback/);
    // a block that is only partly the inert one is a given block: every URL must be loopback
    expect(cloudConfigProblem({ ...c, github: { ...c.github, gitUrl: 'https://github.com' } })).toMatch(/process.*loopback/);
  });

  it.each([
    ['auth: passwd', /"auth" must be one of github, password/],
    ['auth: ""', /"auth"/],
    ['auth: [password]', /"auth"/],
    ['auth: Password', /"auth" must be one of github, password/],
  ])('refuses %j', (line, message) => {
    expect(refusal(`${MIN}\n${line}`)).toMatch(message);
  });

  it('cloudConfigProblem refuses an auth that is neither (a configuration built in code)', () => {
    expect(cloudConfigProblem({ ...parse(PW), auth: 'ldap' as never })).toMatch(/"auth"/);
  });

  // a password user's user.email is <login>@<public host> (spec §13.4): a host the workspace cannot use for it (the URL
  // parser accepts an underscore, an e-mail domain does not) would leave every password user without a ~/.gitconfig
  it('auth: password refuses a public_url whose host name cannot be an e-mail domain (emailHostOf); auth: github does not mind', () => {
    for (const host of ['my_host.example', 'demo_1.halugraph.com']) {
      const text = PW.replace('https://halugraph.com', `https://${host}`);
      expect(refusal(text), host).toMatch(new RegExp(`"public_url" ${host.replace('.', '\\.')}.*e-mail.*<login>@<host>`));
      // the same host is fine with auth: github (GitHub users get GitHub's noreply address)
      expect(parse(`${MIN.replace('https://halugraph.com', `https://${host}`)}`).publicUrl).toBe(`https://${host}`);
      // a configuration built in code is re-checked the same way
      expect(cloudConfigProblem({ ...parse(PW), publicUrl: `https://${host}` }), host).toMatch(/"public_url".*e-mail/);
      expect(cloudConfigProblem({ ...parse(MIN), publicUrl: `https://${host}` }), host).toBeNull();
    }
    // the hosts a deployment uses are fine: a name (an IDN as punycode), localhost names, IP literals, any port
    for (const url of ['https://halugraph.com', 'https://xn--bcher-kva.example', 'https://bücher.example', 'https://demo.halugraph.com:8443']) {
      expect(parse(PW.replace('https://halugraph.com', url)).auth, url).toBe('password');
    }
    for (const url of ['http://hlg.localhost:0', 'http://127.0.0.1:8080', 'http://[::1]:8080']) {
      expect(parse(PW_DEV.replace('http://hlg.localhost:0', url)).auth, url).toBe('password');
      expect(cloudConfigProblem({ ...parse(PW_DEV), publicUrl: url }), url).toBeNull();
    }
  });
});

describe('project_templates (spec §13.8 New project from a template)', () => {
  const T = (entries: string) => `${MIN}\nproject_templates:\n${entries}`;
  const HW = `  - { id: haluworld, title: haluworld, description: "Hello, world.", repo: "https://github.com/acme/haluworld.git" }\n`;

  it('absent or null → none; the parsed shape keeps the order and the repository exactly as written', () => {
    expect(parse(MIN).projectTemplates).toEqual([]);
    expect(parse(`${MIN}\nproject_templates:\n`).projectTemplates).toEqual([]);
    expect(parse(`${MIN}\nproject_templates: []\n`).projectTemplates).toEqual([]);
    const c = parse(
      T(`${HW}  - id: synth-starter
    title: Synth starter ✨
    description: A tiny synth with one oscillator.
    repo: https://git.example.org:8443/group/synth%20starter
    branch: stable/ü
`),
    );
    expect(c.projectTemplates).toEqual([
      { id: 'haluworld', title: 'haluworld', description: 'Hello, world.', repo: 'https://github.com/acme/haluworld.git' },
      { id: 'synth-starter', title: 'Synth starter ✨', description: 'A tiny synth with one oscillator.', repo: 'https://git.example.org:8443/group/synth%20starter', branch: 'stable/ü' },
    ]);
    expect(cloudConfigProblem(c)).toBeNull();
  });

  it('at most 20 templates', () => {
    const entry = (i: number) => `  - { id: t${i}, title: T${i}, description: d, repo: "https://github.com/acme/t${i}.git" }\n`;
    const twenty = Array.from({ length: 20 }, (_, i) => entry(i)).join('');
    expect(parse(T(twenty)).projectTemplates).toHaveLength(20);
    expect(refusal(T(twenty + entry(20)))).toBe('"project_templates" has more than 20 templates');
  });

  it.each([
    ['not a list', `${MIN}\nproject_templates: { id: x }\n`, '"project_templates" must be a list of templates (id, title, description, repo, branch)'],
    ['a text', `${MIN}\nproject_templates: haluworld\n`, '"project_templates" must be a list of templates (id, title, description, repo, branch)'],
    ['an entry that is no mapping', T('  - haluworld\n'), '"project_templates[0]" must be a mapping (id, title, description, repo, branch)'],
    ['a null entry', T('  -\n'), '"project_templates[0]" must be a mapping (id, title, description, repo, branch)'],
    ['a list entry', T('  - [a, b]\n'), '"project_templates[0]" must be a mapping (id, title, description, repo, branch)'],
    ['an unknown key', T('  - { id: x, title: X, description: d, repo: "https://github.com/a/b.git", colour: red }\n'), 'unknown key "project_templates[0].colour"'],
    ['no id', T('  - { title: X, description: d, repo: "https://github.com/a/b.git" }\n'), '"project_templates[0].id" is required'],
    ['an id that is no text', T('  - { id: 12, title: X, description: d, repo: "https://github.com/a/b.git" }\n'), '"project_templates[0].id" must be a non-empty text'],
    ['an empty id', T('  - { id: "", title: X, description: d, repo: "https://github.com/a/b.git" }\n'), '"project_templates[0].id" must be a non-empty text'],
    ['an id that is no slug', T('  - { id: Hello World, title: X, description: d, repo: "https://github.com/a/b.git" }\n'), '"project_templates[0].id" must be a short name: lower-case letters, digits and hyphens (like a project name)'],
    ['an id ending in a hyphen', T('  - { id: hello-, title: X, description: d, repo: "https://github.com/a/b.git" }\n'), '"project_templates[0].id" must be a short name: lower-case letters, digits and hyphens (like a project name)'],
    ['the reserved id', T('  - { id: empty, title: X, description: d, repo: "https://github.com/a/b.git" }\n'), '"project_templates[0].id" "empty" is reserved for the built-in Empty project'],
    ['an id twice', T(`${HW}${HW}`), '"project_templates[1].id" haluworld is used twice'],
    ['no title', T('  - { id: x, description: d, repo: "https://github.com/a/b.git" }\n'), '"project_templates[0].title" is required'],
    ['a title with a control character', T('  - { id: x, title: "a\\tb", description: d, repo: "https://github.com/a/b.git" }\n'), '"project_templates[0].title" contains a control character'],
    ['a long title', T(`  - { id: x, title: "${'é'.repeat(81)}", description: d, repo: "https://github.com/a/b.git" }\n`), '"project_templates[0].title" must be at most 80 characters'],
    ['no description', T('  - { id: x, title: X, repo: "https://github.com/a/b.git" }\n'), '"project_templates[0].description" is required'],
    ['a long description', T(`  - { id: x, title: X, description: "${'d'.repeat(501)}", repo: "https://github.com/a/b.git" }\n`), '"project_templates[0].description" must be at most 500 characters'],
    ['no repo', T('  - { id: x, title: X, description: d }\n'), '"project_templates[0].repo" is required'],
    ['ssh', T('  - { id: x, title: X, description: d, repo: "git@github.com:a/b.git" }\n'), '"project_templates[0].repo" must be an https:// git URL'],
    ['file', T('  - { id: x, title: X, description: d, repo: "file:///srv/a.git" }\n'), '"project_templates[0].repo" must be an https:// git URL'],
    ['ext', T('  - { id: x, title: X, description: d, repo: "ext::sh -c x" }\n'), '"project_templates[0].repo" contains a space or a control character'],
    ['plain http', T('  - { id: x, title: X, description: d, repo: "http://github.com/a/b.git" }\n'), '"project_templates[0].repo" is plain http, which is allowed only for a loopback host with insecure_dev: true (development)'],
    ['loopback http without insecure_dev', T('  - { id: x, title: X, description: d, repo: "http://127.0.0.1:9/a.git" }\n'), '"project_templates[0].repo" is plain http, which is allowed only for a loopback host with insecure_dev: true (development)'],
    ['credentials', T('  - { id: x, title: X, description: d, repo: "https://u:p@github.com/a/b.git" }\n'), '"project_templates[0].repo" must not contain credentials'],
    ['no path', T('  - { id: x, title: X, description: d, repo: "https://github.com" }\n'), '"project_templates[0].repo" must name a repository (a path such as /owner/repo.git)'],
    [
      'the placeholder of the example',
      T('  - { id: haluworld, title: haluworld, description: d, repo: "https://github.com/<owner>/haluworld.git" }\n'),
      '"project_templates[0].repo" (haluworld) still holds a placeholder (<…>): fill in the template repository\'s https:// URL, or delete the entry',
    ],
    ['an invalid branch', T('  - { id: x, title: X, description: d, repo: "https://github.com/a/b.git", branch: "-f" }\n'), '"project_templates[0].branch" is not a valid branch name'],
    ['a branch with a colon', T('  - { id: x, title: X, description: d, repo: "https://github.com/a/b.git", branch: "a:b" }\n'), '"project_templates[0].branch" is not a valid branch name'],
    ['the second entry is named', T(`${HW}  - { id: y, title: Y, description: d, repo: "ssh://github.com/a/b.git" }\n`), '"project_templates[1].repo" must be an https:// git URL'],
  ])('%s', (_name, text, message) => {
    expect(refusal(text)).toBe(message);
  });

  it('http:// on a loopback host with insecure_dev (tests, halugraph-cloud dev)', () => {
    const c = parse(`${DEV}\nproject_templates:\n  - { id: haluworld, title: haluworld, description: d, repo: "http://127.0.0.1:4000/templates/haluworld.git" }\n`);
    expect(c.projectTemplates?.[0].repo).toBe('http://127.0.0.1:4000/templates/haluworld.git');
    expect(refusal(`${DEV}\nproject_templates:\n  - { id: x, title: X, description: d, repo: "http://example.org/a.git" }\n`)).toBe(
      '"project_templates[0].repo" is plain http, which is allowed only for a loopback host with insecure_dev: true (development)',
    );
  });

  it('cloudConfigProblem holds a configuration built in code to the same rules', () => {
    const dev = parse(DEV);
    const ok = { id: 'haluworld', title: 'haluworld', description: 'd', repo: 'http://127.0.0.1:4000/templates/haluworld.git' };
    expect(cloudConfigProblem({ ...dev, projectTemplates: [ok] })).toBeNull();
    expect(cloudConfigProblem({ ...dev, projectTemplates: undefined })).toBeNull();
    expect(cloudConfigProblem({ ...dev, projectTemplates: [ok, ok] })).toBe('"project_templates[1].id" haluworld is used twice');
    expect(cloudConfigProblem({ ...dev, projectTemplates: [{ ...ok, id: 'Bad Id' }] })).toMatch(/^"project_templates\[0\]\.id" must be a short name/);
    expect(cloudConfigProblem({ ...dev, projectTemplates: [{ ...ok, id: 'empty' }] })).toMatch(/reserved/);
    expect(cloudConfigProblem({ ...parse(MIN), projectTemplates: [ok] })).toMatch(/^"project_templates\[0\]\.repo" is plain http/);
    expect(cloudConfigProblem({ ...parse(MIN), projectTemplates: [{ ...ok, repo: 'https://github.com/<owner>/haluworld.git' }] })).toMatch(/^"project_templates\[0\]\.repo" \(haluworld\) still holds a placeholder/);
    expect(cloudConfigProblem({ ...dev, projectTemplates: [{ ...ok, title: '' }] })).toBe('"project_templates[0].title" must be a non-empty text');
    expect(cloudConfigProblem({ ...dev, projectTemplates: [{ ...ok, description: 'x'.repeat(501) }] })).toBe('"project_templates[0].description" must be at most 500 characters');
    expect(cloudConfigProblem({ ...dev, projectTemplates: [{ ...ok, branch: '..' }] })).toBe('"project_templates[0].branch" is not a valid branch name');
    expect(cloudConfigProblem({ ...dev, projectTemplates: Array.from({ length: 21 }, (_, i) => ({ ...ok, id: `t${i}` })) })).toBe('"project_templates" has more than 20 templates');
    expect(cloudConfigProblem({ ...dev, projectTemplates: 'x' as never })).toBe('"project_templates" must be a list of templates (id, title, description, repo, branch)');
    expect(cloudConfigProblem({ ...dev, projectTemplates: [null as never] })).toBe('"project_templates[0]" must be a mapping (id, title, description, repo, branch)');
  });
});

describe('publish_domain and publishing: (spec §13.13 Configuration)', () => {
  const MIB = 1024 * 1024;
  const ON = (extra = '') => `${MIN}publish_domain: halugraph.cc\n${extra}`;
  const DEFAULTS = { domain: 'halugraph.cc', access: 'acl', maxSites: 10, maxSiteBytes: 100 * MIB, maxSiteFiles: 5000 };

  it('off unless publish_domain is set: publish is null; publishing: alone is checked and ignored', () => {
    expect(parse(MIN).publish).toBeNull();
    expect(parse(`${MIN}publish_domain:\n`).publish).toBeNull();
    expect(parse(`${MIN}publishing: { access: everyone, max_sites: 3 }\n`).publish).toBeNull();
    // ignored, but a typo is still a typo (it would bite the day publish_domain is set)
    expect(refusal(`${MIN}publishing: { acces: everyone }\n`)).toBe('unknown key "publishing.acces"');
    expect(refusal(`${MIN}publish_domainn: halugraph.cc\n`)).toBe('unknown key "publish_domainn"');
  });

  it('publish_domain alone: the defaults of the table (access acl, 10 sites of 100 MiB and 5000 files)', () => {
    expect(parse(ON()).publish).toEqual(DEFAULTS);
    expect(parse(ON('publishing:\n')).publish).toEqual(DEFAULTS);
    expect(parse(ON('publishing: {}\n')).publish).toEqual(DEFAULTS);
  });

  it('normalizes the domain: lower case, a trailing dot dropped', () => {
    expect(parse(`${MIN}publish_domain: HaluGraph.CC.\n`).publish?.domain).toBe('halugraph.cc');
    expect(parse(`${MIN}publish_domain: xn--bcher-kva.example\n`).publish?.domain).toBe('xn--bcher-kva.example');
  });

  it('reads the whole mapping, edges included (max_site_mb in bytes)', () => {
    expect(parse(ON('publishing: { access: everyone, max_sites: 100, max_site_mb: 1024, max_site_files: 20000 }\n')).publish).toEqual({
      domain: 'halugraph.cc',
      access: 'everyone',
      maxSites: 100,
      maxSiteBytes: 1024 * MIB,
      maxSiteFiles: 20000,
    });
    expect(parse(ON('publishing: { access: acl, max_sites: 1, max_site_mb: 1, max_site_files: 1 }\n')).publish).toEqual({ domain: 'halugraph.cc', access: 'acl', maxSites: 1, maxSiteBytes: MIB, maxSiteFiles: 1 });
    expect(parse(ON('publishing:\n  access: everyone\n  max_site_mb: 250\n')).publish).toMatchObject({ access: 'everyone', maxSites: 10, maxSiteBytes: 250 * MIB, maxSiteFiles: 5000 });
  });

  it.each([
    ['publishing: 5\n', '"publishing" must be a mapping (key: value)'],
    ['publishing: [access]\n', '"publishing" must be a mapping (key: value)'],
    ['publishing: { max_site_gb: 1 }\n', 'unknown key "publishing.max_site_gb"'],
    ['publishing: { access: all }\n', '"publishing.access" must be acl or everyone'],
    ['publishing: { access: ACL }\n', '"publishing.access" must be acl or everyone'],
    ['publishing: { access: true }\n', '"publishing.access" must be acl or everyone'],
    ['publishing: { access: "" }\n', '"publishing.access" must be acl or everyone'],
    ['publishing: { max_sites: 0 }\n', '"publishing.max_sites" must be at least 1'],
    ['publishing: { max_sites: 101 }\n', '"publishing.max_sites" must be at most 100'],
    ['publishing: { max_sites: 2.5 }\n', '"publishing.max_sites" must be a whole number'],
    ['publishing: { max_sites: "10" }\n', '"publishing.max_sites" must be a number'],
    ['publishing: { max_site_mb: 0 }\n', '"publishing.max_site_mb" must be at least 1'],
    ['publishing: { max_site_mb: 1025 }\n', '"publishing.max_site_mb" must be at most 1024'],
    ['publishing: { max_site_mb: 1.5 }\n', '"publishing.max_site_mb" must be a whole number'],
    ['publishing: { max_site_files: 0 }\n', '"publishing.max_site_files" must be at least 1'],
    ['publishing: { max_site_files: 20001 }\n', '"publishing.max_site_files" must be at most 20000'],
    ['publishing: { max_site_files: .inf }\n', '"publishing.max_site_files" must be a number'],
  ])('refuses %j', (line, message) => {
    expect(refusal(ON(line))).toBe(message);
  });

  describe('*(featured)* publishing.max_featured (spec §13.16 Configuration)', () => {
    it('absent → no field (readers take featuredMax: 50), so a configuration without the key is the one of before', () => {
      for (const text of [ON(), ON('publishing: {}\n'), ON('publishing: { max_featured: null }\n'), ON('publishing: { access: everyone }\n')]) {
        expect(parse(text).publish).not.toHaveProperty('maxFeatured');
      }
      expect(parse(ON()).publish).toEqual(DEFAULTS);
    });

    it.each([0, 1, 50, 199, 200])('accepts max_featured: %s and sets it', (n) => {
      expect(parse(ON(`publishing: { max_featured: ${n} }\n`)).publish).toEqual({ ...DEFAULTS, maxFeatured: n });
    });

    it('reads it with the other keys (block style too)', () => {
      expect(parse(ON('publishing:\n  access: everyone\n  max_sites: 3\n  max_featured: 12\n')).publish).toEqual({ ...DEFAULTS, access: 'everyone', maxSites: 3, maxFeatured: 12 });
    });

    it.each([
      ['publishing: { max_featured: -1 }\n', '"publishing.max_featured" must be at least 0'],
      ['publishing: { max_featured: 201 }\n', '"publishing.max_featured" must be at most 200'],
      ['publishing: { max_featured: 1.5 }\n', '"publishing.max_featured" must be a whole number'],
      ['publishing: { max_featured: "10" }\n', '"publishing.max_featured" must be a number'],
      ['publishing: { max_featured: .inf }\n', '"publishing.max_featured" must be a number'],
      ['publishing: { max_featured: true }\n', '"publishing.max_featured" must be a number'],
      ['publishing: { max_featured: [5] }\n', '"publishing.max_featured" must be a number'],
      ['publishing: { max_feature: 5 }\n', 'unknown key "publishing.max_feature"'],
    ])('refuses %j', (line, message) => {
      expect(refusal(ON(line))).toBe(message);
    });

    it('is checked while publishing is off, like every publishing key (a typo never waits for the domain)', () => {
      expect(parse(`${MIN}publishing: { max_featured: 5 }\n`).publish).toBeNull();
      expect(refusal(`${MIN}publishing: { max_featured: 201 }\n`)).toBe('"publishing.max_featured" must be at most 200');
    });

    it('publishConfig leaves it out unless it is given', () => {
      expect(publishConfig('hlgpub.localhost')).not.toHaveProperty('maxFeatured');
      expect(publishConfig('hlgpub.localhost', { maxFeatured: 0 })).toMatchObject({ maxFeatured: 0 });
    });
  });

  const TWO_LABELS ='must be a registrable domain of exactly two labels, like halugraph.cc';
  it.each([
    ['halugraph.co.uk', `"publish_domain" halugraph.co.uk ${TWO_LABELS}`],
    ['pub.halugraph.cc', `"publish_domain" pub.halugraph.cc ${TWO_LABELS}`],
    ['cc', `"publish_domain" cc ${TWO_LABELS}`],
    ['localhost', `"publish_domain" localhost ${TWO_LABELS}`],
    ['127.0.0.1', '"publish_domain" 127.0.0.1 is an IP address; publishing needs a domain name'],
    ['"10.2"', '"publish_domain" 10.2 is an IP address; publishing needs a domain name'],
    ['example.0x7f', '"publish_domain" example.0x7f is an IP address; publishing needs a domain name'],
    ['"[::1]"', '"publish_domain" must be a domain name (letters, digits, hyphens and dots; no scheme, no port)'],
    ['halugraph.cc:443', '"publish_domain" must be a domain name (letters, digits, hyphens and dots; no scheme, no port)'],
    ['https://halugraph.cc', '"publish_domain" must be a domain name (letters, digits, hyphens and dots; no scheme, no port)'],
    ['bad_label.cc', '"publish_domain" must be a domain name (letters, digits, hyphens and dots; no scheme, no port)'],
    ['-x.cc', '"publish_domain" must be a domain name (letters, digits, hyphens and dots; no scheme, no port)'],
    ['halugraph..cc', '"publish_domain" must be a domain name (letters, digits, hyphens and dots; no scheme, no port)'],
    ['"hälu.cc"', '"publish_domain" must be a domain name (letters, digits, hyphens and dots; no scheme, no port)'],
    ['""', '"publish_domain" must be a non-empty text'],
    ['[halugraph.cc]', '"publish_domain" must be a non-empty text'],
  ])('refuses publish_domain: %s', (value, message) => {
    expect(refusal(`${MIN}publish_domain: ${value}\n`)).toMatch(new RegExp(`^${message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  });

  it('three labels: the refusal says why (cookies to the parent) and that two-part public suffixes are not supported', () => {
    expect(refusal(`${MIN}publish_domain: example.co.uk\n`)).toBe(
      `"publish_domain" example.co.uk ${TWO_LABELS}: a domain under one of your other domains would let published sites set cookies for it, and domains under a two-part public suffix (example.co.uk) are not supported in this version (spec §13.13)`,
    );
  });

  it.each([
    // the public host itself, or a domain that contains it (its own site)
    ['the public host', MIN, 'halugraph.com', '"publish_domain" halugraph.com is the public host halugraph.com'],
    ['a domain that contains the public host', MIN.replace('https://halugraph.com', 'https://app.example.org'), 'example.org', '"publish_domain" example.org contains the public host app.example.org'],
    ['the preview domain', MIN, 'halugraph-preview.com', '"publish_domain" halugraph-preview.com is the preview domain halugraph-preview.com'],
    ['a domain that contains the preview domain', MIN.replace('halugraph-preview.com', 'pv.example.org'), 'example.org', '"publish_domain" example.org contains the preview domain pv.example.org'],
    // ornio's demo: previews on halugraph.com itself
    ['the preview domain of the same-site demo', `${MIN.replace('halugraph-preview.com', 'halugraph.com')}preview_same_site: true\n`, 'halugraph.com', '"publish_domain" halugraph.com is the public host halugraph.com'],
    ['a domain inside a one-label public host', DEV.replace('http://hlg.localhost:0', 'http://localhost:0'), 'hlgpub.localhost', '"publish_domain" hlgpub.localhost is inside the public host localhost'],
    ['a domain inside a one-label preview domain', DEV.replace('preview_domain: hlgpv.localhost', 'preview_domain: localhost'), 'hlgpub.localhost', '"publish_domain" hlgpub.localhost is inside the preview domain localhost'],
  ])('refuses %s (equals, contains or is contained in; no escape hatch)', (_name, base, domain, message) => {
    expect(refusal(`${base}publish_domain: ${domain}\n`)).toBe(`${message}: published sites need a registrable domain of their own, apart from halugraph and its previews (spec §13.13)`);
  });

  it('accepts a separate domain next to every setup: production, the same-site demo, development (hlgpub.localhost)', () => {
    expect(parse(ON()).publish?.domain).toBe('halugraph.cc');
    expect(parse(`${MIN.replace('halugraph-preview.com', 'halugraph.com')}preview_same_site: true\npublish_domain: halugraph.cc\n`).publish?.domain).toBe('halugraph.cc');
    const dev = parse(`${DEV}publish_domain: hlgpub.localhost\npublishing: { access: everyone }\n`);
    expect(dev.publish).toEqual({ ...DEFAULTS, domain: 'hlgpub.localhost', access: 'everyone' });
    expect(cloudConfigProblem(dev)).toBeNull();
    // previews on the public host's own site (halugraph-cloud dev --preview-same-site)
    expect(parse(`${DEV.replace('preview_domain: hlgpv.localhost', 'preview_domain: hlg.localhost')}preview_same_site: true\npublish_domain: hlgpub.localhost\n`).publish?.domain).toBe('hlgpub.localhost');
    // an IP public host is never the same site as a name
    expect(parse(`${DEV.replace('http://hlg.localhost:0', 'http://127.0.0.1:0')}publish_domain: hlgpub.localhost\n`).publish?.domain).toBe('hlgpub.localhost');
  });

  describe('cloudConfigProblem holds a publish configuration built in code to the same rules', () => {
    const dev = () => parse(`${DEV}publish_domain: hlgpub.localhost\n`);
    const withPublish = (over: Record<string, unknown>) => ({ ...dev(), publish: { ...dev().publish!, ...over } as CloudConfig['publish'] });

    it('off (null or absent) and the parsed one pass; tests may use smaller limits, never larger ones', () => {
      expect(cloudConfigProblem({ ...dev(), publish: null })).toBeNull();
      expect(cloudConfigProblem({ ...dev(), publish: undefined })).toBeNull();
      expect(cloudConfigProblem(dev())).toBeNull();
      expect(cloudConfigProblem(withPublish({ maxSiteBytes: 1000, maxSiteFiles: 3, maxSites: 1 }))).toBeNull();
    });

    it('*(featured)* max_featured: absent, 0 and 200 pass (0 is allowed in code as in cloud.yaml)', () => {
      expect(cloudConfigProblem(withPublish({ maxFeatured: undefined }))).toBeNull();
      expect(cloudConfigProblem(withPublish({ maxFeatured: 0 }))).toBeNull();
      expect(cloudConfigProblem(withPublish({ maxFeatured: 200 }))).toBeNull();
    });

    it.each([
      ['upper case', { domain: 'HlgPub.localhost' }, '"publish_domain" must be lower case, without a trailing dot'],
      ['a trailing dot', { domain: 'hlgpub.localhost.' }, '"publish_domain" must be lower case, without a trailing dot'],
      ['three labels', { domain: 'a.hlgpub.localhost' }, `"publish_domain" a.hlgpub.localhost ${TWO_LABELS}`],
      ['an IP address', { domain: '127.0.0.1' }, '"publish_domain" 127.0.0.1 is an IP address'],
      ['no text', { domain: 7 }, '"publish_domain" must be a domain name'],
      ['the public host', { domain: 'hlg.localhost' }, '"publish_domain" hlg.localhost is the public host hlg.localhost'],
      ['the preview domain', { domain: 'hlgpv.localhost' }, '"publish_domain" hlgpv.localhost is the preview domain hlgpv.localhost'],
      ['another access', { access: 'all' }, '"publishing.access" must be acl or everyone'],
      ['no sites', { maxSites: 0 }, '"publishing.max_sites" must be a whole number from 1 to 100'],
      ['too many sites', { maxSites: 101 }, '"publishing.max_sites" must be a whole number from 1 to 100'],
      ['a fraction of a site', { maxSites: 1.5 }, '"publishing.max_sites" must be a whole number from 1 to 100'],
      ['no bytes', { maxSiteBytes: 0 }, '"publishing.max_site_mb" must be from 1 to 1024 (MiB)'],
      ['too many bytes', { maxSiteBytes: 1024 * MIB + 1 }, '"publishing.max_site_mb" must be from 1 to 1024 (MiB)'],
      ['a fraction of a byte', { maxSiteBytes: 1.5 }, '"publishing.max_site_mb" must be from 1 to 1024 (MiB)'],
      ['no files', { maxSiteFiles: 0 }, '"publishing.max_site_files" must be a whole number from 1 to 20000'],
      ['too many files', { maxSiteFiles: 20001 }, '"publishing.max_site_files" must be a whole number from 1 to 20000'],
      ['NaN files', { maxSiteFiles: Number.NaN }, '"publishing.max_site_files" must be a whole number from 1 to 20000'],
      ['*(featured)* fewer than no works', { maxFeatured: -1 }, '"publishing.max_featured" must be a whole number from 0 to 200'],
      ['*(featured)* too many works', { maxFeatured: 201 }, '"publishing.max_featured" must be a whole number from 0 to 200'],
      ['*(featured)* a fraction of a work', { maxFeatured: 1.5 }, '"publishing.max_featured" must be a whole number from 0 to 200'],
      ['*(featured)* NaN works', { maxFeatured: Number.NaN }, '"publishing.max_featured" must be a whole number from 0 to 200'],
      ['*(featured)* works as text', { maxFeatured: '10' }, '"publishing.max_featured" must be a whole number from 0 to 200'],
      ['*(featured)* works null', { maxFeatured: null }, '"publishing.max_featured" must be a whole number from 0 to 200'],
    ])('%s', (_name, over, message) => {
      expect(cloudConfigProblem(withPublish(over))).toMatch(new RegExp(`^${message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    });

    it('the clash rules follow the configuration it is given (a public_url or preview domain changed in code)', () => {
      expect(cloudConfigProblem({ ...dev(), publicUrl: 'http://hlgpub.localhost:4100' })).toMatch(/^"publish_domain" hlgpub\.localhost is the public host hlgpub\.localhost/);
      expect(cloudConfigProblem({ ...dev(), previewDomain: 'pv.hlgpub.localhost' })).toMatch(/^"publish_domain" hlgpub\.localhost contains the preview domain pv\.hlgpub\.localhost/);
      expect(cloudConfigProblem({ ...dev(), publish: 'hlgpub.localhost' as never })).toBe('"publish" must be a publishing configuration (domain, access, maxSites, maxSiteBytes, maxSiteFiles)');
    });
  });
});

describe('cloudConfigProblem (a CloudConfig built in code, re-checked by startGateway)', () => {
  it('a parsed configuration has none', () => {
    expect(cloudConfigProblem(parse(MIN))).toBeNull();
    expect(cloudConfigProblem(parse(DEV))).toBeNull();
  });
  it.each([
    ['process without insecure_dev', (c: CloudConfig) => ({ ...c, insecureDev: false }), /process.*insecure_dev/],
    ['process on a public address', (c: CloudConfig) => ({ ...c, listen: { kind: 'tcp' as const, host: '0.0.0.0', port: 0 } }), /process.*loopback/],
    ['process on a unix socket', (c: CloudConfig) => ({ ...c, listen: { kind: 'unix' as const, path: '/tmp/x.sock' } }), /process.*loopback/],
    ['process against the real GitHub', (c: CloudConfig) => ({ ...c, github: { ...c.github, apiUrl: 'https://api.github.com' } }), /api\.github\.com/],
    ['process against the real GitHub (trailing dot)', (c: CloudConfig) => ({ ...c, github: { ...c.github, apiUrl: 'https://api.github.com.' } }), /github\.api_url.*loopback/],
    ['process with the real GitHub web login', (c: CloudConfig) => ({ ...c, github: { ...c.github, webUrl: 'https://github.com' } }), /github\.web_url.*loopback/],
    ['process with the real GitHub git', (c: CloudConfig) => ({ ...c, github: { ...c.github, gitUrl: 'https://github.com' } }), /github\.git_url.*loopback/],
    ['an attachment limit over 95 MB', (c: CloudConfig) => ({ ...c, limits: { ...c.limits, maxAttachmentMb: 96 } }), /max_attachment_mb/],
    ['a limit over limits_max', (c: CloudConfig) => ({ ...c, limits: { ...c.limits, pids: 9000 } }), /limits\.pids/],
  ])('%s', (_name, change, message) => {
    expect(cloudConfigProblem(change(parse(DEV)))).toMatch(message);
  });
  it('plain http needs insecure_dev', () => {
    expect(cloudConfigProblem({ ...parse(MIN), publicUrl: 'http://halugraph.com' })).toMatch(/http.*insecure_dev/);
  });
});

describe('sameSite (registrable domain, conservative)', () => {
  it.each([
    ['halugraph.com', 'halugraph-preview.com', false],
    ['halugraph.com', 'preview.halugraph.com', true],
    ['halugraph.com', 'halugraph.com', true],
    ['app.halugraph.com', 'pv.halugraph.com', true],
    ['hlg.localhost', 'hlgpv.localhost', false],
    ['hlg.localhost', 'localhost', false],
    ['127.0.0.1', 'hlgpv.localhost', false],
    ['halugraph.co.uk', 'other.co.uk', true],
  ])('%s vs previews under %s → same site %s', (pub, preview, expected) => {
    expect(sameSite(pub, preview)).toBe(expected);
  });
});

describe('resolveListenPort', () => {
  it('puts the real port into a development public_url and preview_port that say 0', () => {
    const c = resolveListenPort(parse(DEV), 41234);
    expect(c.publicUrl).toBe('http://hlg.localhost:41234');
    expect(c.previewPort).toBe(41234);
  });
  it('leaves a production configuration alone', () => {
    const c = parse(MIN);
    expect(resolveListenPort(c, 8080)).toEqual(c);
  });
});

describe('loadCloudConfig', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hlg-cloudcfg-'));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('reads a file and names it in errors', async () => {
    const file = path.join(dir, 'cloud ü.yaml');
    await fs.writeFile(file, MIN);
    const c = await loadCloudConfig(file, { version: '9.9.9' });
    expect(c.version).toBe('9.9.9');
    await fs.writeFile(file, `${MIN}\nbogus: 1`);
    await expect(loadCloudConfig(file)).rejects.toThrow(/cloud ü\.yaml.*unknown key "bogus"/);
  });
  it('refuses a missing file and a huge one', async () => {
    await expect(loadCloudConfig(path.join(dir, 'missing.yaml'))).rejects.toThrow(CloudConfigError);
    const big = path.join(dir, 'big.yaml');
    await fs.writeFile(big, `${MIN}\n#${'x'.repeat(1024 * 1024)}`);
    await expect(loadCloudConfig(big)).rejects.toThrow(/too large/);
  });
});

describe('loadGatewaySecrets (spec §13.9)', () => {
  let dir: string;
  const key = Buffer.alloc(32, 7);
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hlg-creds-'));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('reads the systemd credentials: raw 32-byte key or base64 of 32 bytes; trims the secret', async () => {
    await fs.writeFile(path.join(dir, 'github-client-secret'), 'sekrit\n');
    await fs.writeFile(path.join(dir, 'session-key'), key);
    const s = await loadGatewaySecrets(parse(MIN), { CREDENTIALS_DIRECTORY: dir });
    expect(s.githubClientSecret).toBe('sekrit');
    expect(Buffer.from(s.sessionKey).equals(key)).toBe(true);
    await fs.writeFile(path.join(dir, 'session-key'), key.toString('base64') + '\n');
    const s2 = await loadGatewaySecrets(parse(MIN), { CREDENTIALS_DIRECTORY: dir });
    expect(Buffer.from(s2.sessionKey).equals(key)).toBe(true);
  });

  it('refuses missing credentials, an empty secret and a key of the wrong size — without echoing them', async () => {
    await expect(loadGatewaySecrets(parse(MIN), {})).rejects.toThrow(/CREDENTIALS_DIRECTORY/);
    await expect(loadGatewaySecrets(parse(MIN), { CREDENTIALS_DIRECTORY: dir })).rejects.toThrow(/github-client-secret/);
    await fs.writeFile(path.join(dir, 'github-client-secret'), '\n');
    await expect(loadGatewaySecrets(parse(MIN), { CREDENTIALS_DIRECTORY: dir })).rejects.toThrow(/github-client-secret.*empty/);
    await fs.writeFile(path.join(dir, 'github-client-secret'), 'sekrit');
    await expect(loadGatewaySecrets(parse(MIN), { CREDENTIALS_DIRECTORY: dir })).rejects.toThrow(/session-key/);
    await fs.writeFile(path.join(dir, 'session-key'), 'c2hvcnQ-key-that-is-not-32-bytes-long');
    const err = await loadGatewaySecrets(parse(MIN), { CREDENTIALS_DIRECTORY: dir }).catch((e: Error) => e);
    expect(String(err)).toMatch(/session-key.*32 bytes/);
    expect(String(err)).not.toMatch(/c2hvcnQ/);
  });

  it('refuses any HALUGRAPH_DEV_* variable without insecure_dev, even next to systemd credentials (spec §13.9)', async () => {
    await fs.writeFile(path.join(dir, 'github-client-secret'), 'sekrit\n');
    await fs.writeFile(path.join(dir, 'session-key'), key);
    for (const extra of [{ HALUGRAPH_DEV_SESSION_KEY: key.toString('hex') }, { HALUGRAPH_DEV_GITHUB_CLIENT_SECRET: 'x' }, { HALUGRAPH_DEV_GITHUB_APP_KEY: '-----BEGIN PRIVATE KEY-----' }, { HALUGRAPH_DEV_ANYTHING: '' }]) {
      const err = await loadGatewaySecrets(parse(MIN), { CREDENTIALS_DIRECTORY: dir, ...extra }).catch((e: Error) => e);
      expect(err).toBeInstanceOf(CloudConfigError);
      expect(String(err)).toMatch(new RegExp(`${Object.keys(extra)[0]}.*insecure_dev`));
      expect(String(err)).not.toMatch(/BEGIN PRIVATE KEY|sekrit/);
    }
    // with insecure_dev the systemd credentials still win
    const s = await loadGatewaySecrets(parse(DEV), { CREDENTIALS_DIRECTORY: dir, HALUGRAPH_DEV_GITHUB_APP_KEY: 'k' });
    expect(s.githubClientSecret).toBe('sekrit');
  });

  it('reads HALUGRAPH_DEV_* only with insecure_dev', async () => {
    const env = { HALUGRAPH_DEV_GITHUB_CLIENT_SECRET: 'dev-secret', HALUGRAPH_DEV_SESSION_KEY: key.toString('base64url') };
    const s = await loadGatewaySecrets(parse(DEV), env);
    expect(s.githubClientSecret).toBe('dev-secret');
    expect(Buffer.from(s.sessionKey).equals(key)).toBe(true);
    const hex = await loadGatewaySecrets(parse(DEV), { ...env, HALUGRAPH_DEV_SESSION_KEY: key.toString('hex') });
    expect(Buffer.from(hex.sessionKey).equals(key)).toBe(true);
    await expect(loadGatewaySecrets(parse(MIN), env)).rejects.toThrow(/HALUGRAPH_DEV_.*insecure_dev/);
    await expect(loadGatewaySecrets(parse(DEV), { HALUGRAPH_DEV_GITHUB_CLIENT_SECRET: 'x' })).rejects.toThrow(/HALUGRAPH_DEV_SESSION_KEY/);
  });
});

describe('loadGatewaySecrets with auth: password (spec §13.3: no GitHub App, so no client secret)', () => {
  let dir: string;
  const key = Buffer.alloc(32, 9);
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hlg-creds pw ü-'));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('systemd credentials: only session-key is read; github-client-secret is neither needed nor loaded', async () => {
    await fs.writeFile(path.join(dir, 'session-key'), key);
    const s = await loadGatewaySecrets(parse(PW), { CREDENTIALS_DIRECTORY: dir });
    expect(Buffer.from(s.sessionKey).equals(key)).toBe(true);
    expect(s.githubClientSecret).toBeUndefined();
    expect('githubClientSecret' in s).toBe(false);
    // a client secret left over from auth: github is not loaded either
    await fs.writeFile(path.join(dir, 'github-client-secret'), 'left-over\n');
    const s2 = await loadGatewaySecrets(parse(PW), { CREDENTIALS_DIRECTORY: dir });
    expect(s2.githubClientSecret).toBeUndefined();
    // the session key is still required
    await fs.rm(path.join(dir, 'session-key'));
    await expect(loadGatewaySecrets(parse(PW), { CREDENTIALS_DIRECTORY: dir })).rejects.toThrow(/session-key/);
  });

  it('development: HALUGRAPH_DEV_SESSION_KEY alone is enough; a dev client secret is ignored, never kept', async () => {
    const s = await loadGatewaySecrets(parse(PW_DEV), { HALUGRAPH_DEV_SESSION_KEY: key.toString('hex') });
    expect(Buffer.from(s.sessionKey).equals(key)).toBe(true);
    expect(s.githubClientSecret).toBeUndefined();
    const s2 = await loadGatewaySecrets(parse(PW_DEV), { HALUGRAPH_DEV_SESSION_KEY: key.toString('hex'), HALUGRAPH_DEV_GITHUB_CLIENT_SECRET: 'dev-secret' });
    expect(s2.githubClientSecret).toBeUndefined();
    await expect(loadGatewaySecrets(parse(PW_DEV), { HALUGRAPH_DEV_GITHUB_CLIENT_SECRET: 'dev-secret' })).rejects.toThrow(/HALUGRAPH_DEV_SESSION_KEY/);
    const none = await loadGatewaySecrets(parse(PW_DEV), {}).catch((e: Error) => e);
    expect(String(none)).toMatch(/HALUGRAPH_DEV_SESSION_KEY/);
    expect(String(none)).not.toMatch(/GITHUB_CLIENT_SECRET/);
  });

  it('HALUGRAPH_DEV_* without insecure_dev is still a startup error', async () => {
    await fs.writeFile(path.join(dir, 'session-key'), key);
    await expect(loadGatewaySecrets(parse(PW), { CREDENTIALS_DIRECTORY: dir, HALUGRAPH_DEV_SESSION_KEY: key.toString('hex') })).rejects.toThrow(/HALUGRAPH_DEV_SESSION_KEY.*insecure_dev/);
  });
});

describe('releaseName (spec §13.9 releases; the version the gateway labels, starts and serves)', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hlg-release ü-'));
    await fs.mkdir(path.join(dir, 'dist'), { recursive: true });
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });
  it('the bundle: <version>-<sha7> from dist/build-info.json (or <version>-nogit)', async () => {
    await fs.writeFile(path.join(dir, 'dist', 'build-info.json'), '{"version": "0.1.0", "commit": "abc1234", "dirty": false}\n');
    expect(await releaseName({ root: dir, fromSource: false })).toBe('0.1.0-abc1234');
    await fs.writeFile(path.join(dir, 'dist', 'build-info.json'), '{"version": "0.2.0-rc.1", "commit": "nogit", "dirty": true}\n');
    expect(await releaseName({ root: dir, fromSource: false })).toBe('0.2.0-rc.1-nogit');
  });
  it('the sources (or a bundle without build-info.json): <version>-dev', async () => {
    await fs.writeFile(path.join(dir, 'dist', 'build-info.json'), '{"version": "0.1.0", "commit": "abc1234", "dirty": false}\n');
    expect(await releaseName({ root: dir, fromSource: true })).toBe(`${HALUGRAPH_VERSION}-dev`);
    await fs.rm(path.join(dir, 'dist', 'build-info.json'));
    expect(await releaseName({ root: dir, fromSource: false })).toBe(`${HALUGRAPH_VERSION}-dev`);
    // these tests run from the sources
    expect(await releaseName()).toBe(`${HALUGRAPH_VERSION}-dev`);
  });
  it.each([
    ['not json', /build-info\.json/],
    ['{"version": "0.1.0", "commit": "ABC1234"}', /build-info\.json.*commit/],
    ['{"version": "0.1.0", "commit": "abc12345"}', /build-info\.json.*commit/],
    ['{"version": "../0.1.0", "commit": "abc1234"}', /build-info\.json.*version/],
    ['{"version": "", "commit": "abc1234"}', /build-info\.json.*version/],
    ['[]', /build-info\.json/],
  ])('a damaged build-info.json %j is a startup error naming the file', async (text, message) => {
    await fs.writeFile(path.join(dir, 'dist', 'build-info.json'), text);
    await expect(releaseName({ root: dir, fromSource: false })).rejects.toThrow(message);
    await expect(releaseName({ root: dir, fromSource: false })).rejects.toBeInstanceOf(CloudConfigError);
  });
  it('loadCloudConfig gives the configuration this release name unless one is passed', async () => {
    const file = path.join(dir, 'cloud.yaml');
    await fs.writeFile(file, MIN);
    expect((await loadCloudConfig(file)).version).toBe(`${HALUGRAPH_VERSION}-dev`);
    await fs.writeFile(path.join(dir, 'dist', 'build-info.json'), '{"version": "0.1.0", "commit": "abc1234", "dirty": false}\n');
    expect((await loadCloudConfig(file, { release: { root: dir, fromSource: false } })).version).toBe('0.1.0-abc1234');
    expect((await loadCloudConfig(file, { version: '1.2.3-abcdef0' })).version).toBe('1.2.3-abcdef0');
  });
});

describe('firewall.extra_blocked_hosts and the network limits (spec §13.4, §13.9)', () => {
  it('reads the names (lower-cased, a trailing dot dropped) and the caps of limits / limits_max', () => {
    const c = parse(`${MIN}
firewall: { extra_blocked: [2.86.135.216], extra_blocked_hosts: [fg.nilware.io, TKD.nilware.io.] }
limits: { net_down_mbit: 100, net_up_mbit: 50 }
limits_max: { net_down_mbit: 1000, net_up_mbit: 500 }
`);
    expect(c.firewall).toEqual({ extraBlocked: ['2.86.135.216'], extraBlockedHosts: ['fg.nilware.io', 'tkd.nilware.io'] });
    expect(c.limits).toMatchObject({ netDownMbit: 100, netUpMbit: 50 });
    expect(c.limitsMax).toMatchObject({ netDownMbit: 1000, netUpMbit: 500 });
    // one direction only: the other has no cap
    const down = parse(`${MIN}\nlimits: { net_down_mbit: 100 }`);
    expect(down.limits.netDownMbit).toBe(100);
    expect(down.limits).not.toHaveProperty('netUpMbit');
  });

  it.each([
    [`${MIN}\nfirewall: { extra_blocked_hosts: fg.nilware.io }`, /"firewall\.extra_blocked_hosts" must be a list of host names/],
    [`${MIN}\nfirewall: { extra_blocked_hosts: [1.2.3.4] }`, /extra_blocked_hosts\[0\].*not a host name.*extra_blocked/],
    [`${MIN}\nfirewall: { extra_blocked_hosts: ["*.nilware.io"] }`, /extra_blocked_hosts\[0\]/],
    [`${MIN}\nfirewall: { extra_blocked_hosts: [localhost] }`, /extra_blocked_hosts\[0\]/],
    [`${MIN}\nfirewall: { extra_blocked_hosts: [fg.nilware.io, x.example, FG.nilware.io] }`, /extra_blocked_hosts\[2\].*fg\.nilware\.io.*twice/],
    [`${MIN}\nfirewall: { extra_blocked_hosts: [${Array.from({ length: 51 }, (_, i) => `h${i}.example`).join(', ')}] }`, /at most 50/],
    [`${MIN}\nfirewall: { extra_blocked_hosts: [42] }`, /extra_blocked_hosts\[0\]/],
    [`${MIN}\nfirewall: { blocked_hosts: [] }`, /unknown key "firewall\.blocked_hosts"/],
    [`${MIN}\nlimits: { net_down_mbit: 0 }`, /limits\.net_down_mbit.*at least 1/],
    [`${MIN}\nlimits: { net_up_mbit: 1.5 }`, /limits\.net_up_mbit.*whole number/],
    [`${MIN}\nlimits: { net_down_mbit: 1001 }`, /limits\.net_down_mbit.*\(1001\) is above limits_max\.net_down_mbit \(1000\)/],
    [`${MIN}\nlimits: { net_up_mbit: 501 }`, /limits\.net_up_mbit.*limits_max\.net_up_mbit \(500\)/],
    [`${MIN}\nlimits_max: { net_down_mbit: 10001 }`, /limits_max\.net_down_mbit.*at most 10000/],
    [`${MIN}\nlimits: { net_down_mbit: "100" }`, /limits\.net_down_mbit.*number/],
  ])('refuses %#', (text, re) => {
    expect(refusal(text)).toMatch(re);
  });

  it('a limits_max above the default allows a larger cap; none set anywhere is no cap', () => {
    expect(parse(`${MIN}\nlimits: { net_down_mbit: 2000 }\nlimits_max: { net_down_mbit: 10000 }`).limits.netDownMbit).toBe(2000);
    expect(parse(MIN).limits).not.toHaveProperty('netDownMbit');
  });

  it('cloudConfigProblem holds a configuration built in code to the same rules', () => {
    const c = parse(MIN);
    expect(cloudConfigProblem({ ...c, limits: { ...c.limits, netDownMbit: 1001 } })).toMatch(/limits\.net_down_mbit/);
    expect(cloudConfigProblem({ ...c, limits: { ...c.limits, netUpMbit: 0 } })).toMatch(/limits\.net_up_mbit/);
    expect(cloudConfigProblem({ ...c, firewall: { extraBlocked: [], extraBlockedHosts: ['Not A Host'] } })).toMatch(/extra_blocked_hosts/);
    expect(cloudConfigProblem({ ...c, firewall: { extraBlocked: [] } })).toBeNull();
    expect(cloudConfigProblem({ ...c, limits: { ...c.limits, netDownMbit: 100, netUpMbit: 50 } })).toBeNull();
  });
});

describe('limits.max_zip_upload_mb and limits.download_gb_per_day (spec §13.9, §13.15)', () => {
  it('are optional: absent → not set, and the effective numbers are the defaults (95 MiB, 10 GB a day)', () => {
    const c = parse(MIN);
    expect(c.limits).not.toHaveProperty('maxZipUploadMb');
    expect(c.limits).not.toHaveProperty('downloadGbPerDay');
    expect(zipUploadMaxBytes(c.limits)).toBe(95 * 1024 * 1024);
    expect(downloadBytesPerDay(c.limits)).toBe(10 * 1e9);
  });

  it('read with their bounds: 1 … 95 MiB and 1 … 1000 GB, whole numbers', () => {
    const c = parse(`${MIN}\nlimits: { max_zip_upload_mb: 20, download_gb_per_day: 1000 }`);
    expect(c.limits).toMatchObject({ maxZipUploadMb: 20, downloadGbPerDay: 1000 });
    expect(zipUploadMaxBytes(c.limits)).toBe(20 * 1024 * 1024);
    expect(downloadBytesPerDay(c.limits)).toBe(1000 * 1e9);
    expect(parse(`${MIN}\nlimits: { max_zip_upload_mb: 1, download_gb_per_day: 1 }`).limits).toMatchObject({ maxZipUploadMb: 1, downloadGbPerDay: 1 });
    expect(parse(`${MIN}\nlimits: { max_zip_upload_mb: 95 }`).limits.maxZipUploadMb).toBe(95);
  });

  it.each([
    [`${MIN}\nlimits: { max_zip_upload_mb: 96 }`, /"limits\.max_zip_upload_mb" must be at most 95/],
    [`${MIN}\nlimits: { max_zip_upload_mb: 0 }`, /"limits\.max_zip_upload_mb" must be at least 1/],
    [`${MIN}\nlimits: { max_zip_upload_mb: 10.5 }`, /"limits\.max_zip_upload_mb" must be a whole number/],
    [`${MIN}\nlimits: { max_zip_upload_mb: "95" }`, /"limits\.max_zip_upload_mb" must be a number/],
    [`${MIN}\nlimits: { download_gb_per_day: 1001 }`, /"limits\.download_gb_per_day" must be at most 1000/],
    [`${MIN}\nlimits: { download_gb_per_day: 0 }`, /"limits\.download_gb_per_day" must be at least 1/],
    [`${MIN}\nlimits: { download_gb_per_day: 2.5 }`, /"limits\.download_gb_per_day" must be a whole number/],
    // not ACL overrides, so not in limits_max either
    [`${MIN}\nlimits_max: { max_zip_upload_mb: 95 }`, /unknown key "limits_max\.max_zip_upload_mb"/],
    [`${MIN}\nlimits_max: { download_gb_per_day: 10 }`, /unknown key "limits_max\.download_gb_per_day"/],
  ])('refuses %#', (text, re) => {
    expect(refusal(text)).toMatch(re);
  });

  it('cloudConfigProblem holds a configuration built in code to the same bounds', () => {
    const c = parse(MIN);
    expect(cloudConfigProblem({ ...c, limits: { ...c.limits, maxZipUploadMb: 96 } })).toMatch(/max_zip_upload_mb/);
    expect(cloudConfigProblem({ ...c, limits: { ...c.limits, maxZipUploadMb: 0 } })).toMatch(/max_zip_upload_mb/);
    expect(cloudConfigProblem({ ...c, limits: { ...c.limits, downloadGbPerDay: 1001 } })).toMatch(/download_gb_per_day/);
    expect(cloudConfigProblem({ ...c, limits: { ...c.limits, downloadGbPerDay: 0.5 } })).toMatch(/download_gb_per_day/);
    expect(cloudConfigProblem({ ...c, limits: { ...c.limits, maxZipUploadMb: 95, downloadGbPerDay: 10 } })).toBeNull();
  });

  it('the defaults are the shared constants (zipRules.ts)', () => {
    expect(MAX_ZIP_UPLOAD_MB).toBe(95);
    expect(DEFAULT_DOWNLOAD_GB_PER_DAY).toBe(10);
    expect(MAX_DOWNLOAD_GB_PER_DAY).toBe(1000);
  });
});

describe('ai: halugraph AI (spec §13.17 Configuration)', () => {
  const MIB = 1024 * 1024;
  const FLASH = 'gemini-3.8-flash';
  const P2026 = { model: FLASH, from: '2026-09-02', inputPico: 750_000, outputPico: 3_750_000, cachedInputPico: 75_000, audioInputPico: 750_000 };
  const P2027 = { model: FLASH, from: '2027-01-01', inputPico: 1_500_000, outputPico: 7_500_000, cachedInputPico: 150_000, audioInputPico: 1_500_000 };
  /** cloud.yaml with this `ai:` value (flow style on one line, or a block that starts on the next line). */
  const AI = (value: string) => `${MIN}ai: ${value}\n`;
  const DEFAULTS: AiConfig = {
    access: 'everyone',
    dailyBudgetMicroUsd: 5_000_000,
    totalBudgetMicroUsd: 15_000_000,
    model: FLASH,
    thinking: 'medium',
    upstreamIp: 'ipv6',
    prices: [],
    maxOutputTokens: 32_000,
    contextTokens: 1_048_576,
    maxRequestBytes: 50 * MIB,
    concurrencyPerUser: 4,
    concurrencyTotal: 12,
  };
  // a full example, comments included: two price periods of one model (tests keep the two-period fixture)
  const EXAMPLE_AI = `${MIN}ai:                                     # halugraph AI (§13.17): Gemini for OpenCode in workspaces; absent = off
  access: everyone                      # or acl: only ACL entries with ai_daily_usd (above 0, or default)
  daily_usd_per_user: 5                 # USD per user and UTC day (an ACL entry's ai_daily_usd overrides the amount); 0 = off for everyone
  daily_usd_total: 15                   # USD per UTC day, all users together
  model: gemini-3.8-flash
  thinking: medium                      # low, medium or high: set on every request
  upstream_ip: ipv6                     # how the broker reaches Google: ipv6 (the key restricted to ornio's IPv6 address) or ipv4
  prices:                               # USD per 1M tokens, Google's paid Standard tier, per model; none for the model today = off
    - { model: gemini-3.8-flash, from: 2026-09-02, input: 0.75, output: 3.75, cached_input: 0.075 }   # through 2026-12-31
    - { model: gemini-3.8-flash, from: 2027-01-01, input: 1.50, output: 7.50, cached_input: 0.15 }
`;
  const MODEL = (where: string) => `"${where}" must be a Gemini model name such as ${FLASH} (gemini- and lower-case letters, digits, dots and hyphens; at most 64 characters)`;
  const PRICE = (keys: string) => `{ prices: [ { ${keys} } ] }`;
  const OK_PRICE = `model: ${FLASH}, from: 2026-09-02, input: 0.75, output: 3.75, cached_input: 0.075`;
  /** n price entries of one model, each a day after the one before. */
  const manyPrices = (n: number) =>
    `{ prices: [ ${Array.from({ length: n }, (_, i) => `{ model: ${FLASH}, from: 2026-${String(1 + Math.floor(i / 28)).padStart(2, '0')}-${String(1 + (i % 28)).padStart(2, '0')}, input: 0.75, output: 3.75, cached_input: 0.075 }`).join(', ')} ] }`;

  it('absent → null (off); a bare ai: with nothing under it (all commented out) is off too', () => {
    expect(parse(MIN).ai).toBeNull();
    expect(parse(`${MIN}ai:\n`).ai).toBeNull();
    expect(parse(`${MIN}ai:\n#  access: everyone\n#  daily_usd_per_user: 5\n`).ai).toBeNull();
  });

  it('reads the full example exactly: budgets in micro-USD, prices in pico-USD per token, the defaults of the table', () => {
    const c = parse(EXAMPLE_AI);
    expect(c.ai).toEqual({ ...DEFAULTS, prices: [P2026, P2027] });
    // a day's price: the last entry of the model whose from is on or before it
    expect(priceFor(c.ai!.prices, FLASH, '2026-12-31')).toEqual(P2026);
    expect(priceFor(c.ai!.prices, FLASH, '2027-01-01')).toEqual(P2027);
    expect(priceFor(c.ai!.prices, FLASH, '2026-09-01')).toBeNull();
    expect(cloudConfigProblem(c)).toBeNull();
  });

  it("reads the owner's shipped block (spec §13.9: one price, daily_usd_total 8)", () => {
    const c = parse(`${MIN}ai:
  access: everyone
  daily_usd_per_user: 5
  daily_usd_total: 8                    # Tier 1: 8 × 31 = $248 a month
  model: gemini-3.8-flash
  thinking: medium
  upstream_ip: ipv6
  prices:
    - { model: gemini-3.8-flash, from: 2026-09-02, input: 0.75, output: 3.75, cached_input: 0.075 }   # Google lists $1.50 / $7.50 / $0.15 from 2027-01-01
`);
    expect(c.ai).toEqual({ ...DEFAULTS, totalBudgetMicroUsd: 8_000_000, prices: [P2026] });
  });

  it('reads every key at its bounds (block style), and the other ends of the ranges', () => {
    const c = parse(`${MIN}ai:
  access: acl
  daily_usd_per_user: 1000
  daily_usd_total: 100000
  model: gemini-3-pro-preview
  thinking: high
  upstream_ip: ipv4
  prices:
    - model: gemini-3-pro-preview
      from: 2026-01-31
      input: 1000
      output: 0.000001
      cached_input: 999.999999
      input_audio: 0.5
  max_output_tokens: 65536
  context_tokens: 32768
  max_request_mb: 1
  concurrency_per_user: 16
  concurrency_total: 64
`);
    expect(c.ai).toEqual({
      access: 'acl',
      dailyBudgetMicroUsd: 1_000_000_000,
      totalBudgetMicroUsd: 100_000_000_000,
      model: 'gemini-3-pro-preview',
      thinking: 'high',
      upstreamIp: 'ipv4',
      prices: [{ model: 'gemini-3-pro-preview', from: '2026-01-31', inputPico: 1_000_000_000, outputPico: 1, cachedInputPico: 999_999_999, audioInputPico: 500_000 }],
      maxOutputTokens: 65_536,
      contextTokens: 32_768,
      maxRequestBytes: MIB,
      concurrencyPerUser: 16,
      concurrencyTotal: 64,
    });
    expect(parse(AI('{ thinking: low, daily_usd_per_user: 0, daily_usd_total: 0.01, max_output_tokens: 1024, context_tokens: 2097152, max_request_mb: 100, concurrency_per_user: 1, concurrency_total: 1 }')).ai).toEqual({
      ...DEFAULTS,
      thinking: 'low',
      // 0 = off for everyone, whatever the ACL says (aiBudgetFor): it parses
      dailyBudgetMicroUsd: 0,
      totalBudgetMicroUsd: 10_000,
      maxOutputTokens: 1024,
      contextTokens: 2_097_152,
      maxRequestBytes: 100 * MIB,
      concurrencyPerUser: 1,
      concurrencyTotal: 1,
    });
    expect(parse(AI(manyPrices(40))).ai?.prices).toHaveLength(40);
  });

  it('ai: {} is off-shaped — the defaults and no price (off with its reason, not an error); the code default of daily_usd_total stays 15 (the owner\'s decision, spec §13.17)', () => {
    expect(parse(AI('{}')).ai).toEqual(DEFAULTS);
    expect(parse(AI('{ prices: [] }')).ai).toEqual(DEFAULTS);
    expect(parse(AI('{ prices: }')).ai).toEqual(DEFAULTS);
    expect(aiConfig()).toEqual(DEFAULTS);
    expect(AI_LIMITS.dailyUsdTotal.def).toBe(15);
    expect(AI_LIMITS.dailyUsdPerUser.def).toBe(5);
    expect(AI_DEFAULT_MODEL).toBe(FLASH);
    // a price only for another model: it parses; the configured model has no price (off that day)
    const other = parse(AI(PRICE('model: gemini-3-pro-preview, from: 2026-09-02, input: 2, output: 12, cached_input: 0.2'))).ai!;
    expect(priceFor(other.prices, other.model, '2026-10-11')).toBeNull();
  });

  it('from: unquoted, quoted (both kinds) and a YAML 1.1 timestamp read the same', () => {
    for (const from of ['2026-09-02', '"2026-09-02"', "'2026-09-02'"]) {
      expect(parse(AI(PRICE(`model: ${FLASH}, from: ${from}, input: 0.75, output: 3.75, cached_input: 0.075`))).ai?.prices, from).toEqual([P2026]);
    }
    // YAML 1.1 reads an unquoted date as a timestamp: still the day it names
    expect(parseCloudConfig(`%YAML 1.1\n---\n${AI(PRICE(OK_PRICE))}`, { version: '0.1.0' }).ai?.prices).toEqual([P2026]);
    // a YAML 1.1 timestamp with a time of day is not a day (only midnight UTC is); in YAML 1.2 it is a string, refused too
    for (const yaml of ['%YAML 1.1\n---\n', '']) {
      for (const at of ['2026-09-02T12:00:00Z', '2026-09-02T00:00:00.001Z', '2026-09-02 23:59:59']) {
        const text = `${yaml}${AI(PRICE(`model: ${FLASH}, from: ${at}, input: 0.75, output: 3.75, cached_input: 0.075`))}`;
        expect(() => parseCloudConfig(text, { version: '0.1.0' }), text).toThrow(new CloudConfigError('"ai.prices[0].from" must be a date YYYY-MM-DD (the first UTC day of the price)'));
      }
    }
  });

  it('the prices of several models: each model in date order, the list sorted by (model, from); the same from for two models is fine', () => {
    const c = parse(`${MIN}ai:
  prices:
    - { model: gemini-3.8-flash, from: 2026-09-02, input: 0.75, output: 3.75, cached_input: 0.075 }
    - { model: gemini-3-pro-preview, from: 2026-09-02, input: 2, output: 12, cached_input: 0.2 }
    - { model: gemini-3.8-flash, from: 2027-01-01, input: 1.50, output: 7.50, cached_input: 0.15 }
    - { model: gemini-3-pro-preview, from: 2026-10-01, input: 2.5, output: 15, cached_input: 0.25, input_audio: 3 }
`);
    const pro = (from: string, input: number, output: number, cached: number, audio = input) => ({ model: 'gemini-3-pro-preview', from, inputPico: input, outputPico: output, cachedInputPico: cached, audioInputPico: audio });
    // "-" (0x2d) sorts before "." (0x2e): gemini-3-pro-preview before gemini-3.8-flash
    expect(c.ai?.prices).toEqual([pro('2026-09-02', 2_000_000, 12_000_000, 200_000), pro('2026-10-01', 2_500_000, 15_000_000, 250_000, 3_000_000), P2026, P2027]);
    expect(cloudConfigProblem(c)).toBeNull();
  });

  it('money is exact: cents for budgets, six decimals for prices (seeded)', () => {
    const SEED = 20261011;
    const rng = makeRng(SEED);
    for (let i = 0; i < 200; i++) {
      const cents = rng.int(100_001);
      const totalCents = 1 + rng.int(10_000_000);
      const micro = 1 + rng.int(1_000_000_000);
      const text = AI(`{ daily_usd_per_user: ${(cents / 100).toFixed(2)}, daily_usd_total: ${(totalCents / 100).toFixed(2)}, prices: [ { model: ${FLASH}, from: 2026-09-02, input: ${(micro / 1e6).toFixed(6)}, output: 1, cached_input: 1 } ] }`);
      const ai = parse(text).ai!;
      expect([ai.dailyBudgetMicroUsd, ai.totalBudgetMicroUsd, ai.prices[0].inputPico], `seed ${SEED} round ${i}: ${text}`).toEqual([cents * 10_000, totalCents * 10_000, micro]);
    }
  });

  it.each([
    ['ai: 5', '"ai" must be a mapping (key: value)'],
    ['ai: [everyone]', '"ai" must be a mapping (key: value)'],
    ['ai: { thinkng: medium }', 'unknown key "ai.thinkng"'],
    // never a key and never an upstream in cloud.yaml (spec §13.17 Secrets and environment)
    ['ai: { upstream_url: "https://example.com" }', 'unknown key "ai.upstream_url"'],
    ['ai: { key: secret }', 'unknown key "ai.key"'],
    ['ai: { access: public }', '"ai.access" must be one of everyone, acl'],
    ['ai: { access: ACL }', '"ai.access" must be one of everyone, acl'],
    ['ai: { thinking: max }', '"ai.thinking" must be one of minimal, low, medium, high, xhigh'],
    ['ai: { upstream_ip: v6 }', '"ai.upstream_ip" must be one of ipv6, ipv4'],
    ['ai: { model: models/gemini-3.8-flash }', MODEL('ai.model')],
    ['ai: { model: claude-x }', MODEL('ai.model')],
    ['ai: { model: Gemini-3 }', MODEL('ai.model')],
    ['ai: { model: "gemini-" }', MODEL('ai.model')],
    ['ai: { model: "gemini-3\'x" }', MODEL('ai.model')],
    [`ai: { model: gemini-${'a'.repeat(58)} }`, MODEL('ai.model')],
    ['ai: { model: 3 }', '"ai.model" must be a non-empty text'],
    ['ai: { daily_usd_per_user: -1 }', '"ai.daily_usd_per_user" must be at least 0'],
    ['ai: { daily_usd_per_user: 1001 }', '"ai.daily_usd_per_user" must be at most 1000'],
    ['ai: { daily_usd_per_user: 1.234 }', '"ai.daily_usd_per_user" must have at most 2 decimals (cents)'],
    ['ai: { daily_usd_per_user: "5" }', '"ai.daily_usd_per_user" must be a number'],
    ['ai: { daily_usd_per_user: .inf }', '"ai.daily_usd_per_user" must be a number'],
    ['ai: { daily_usd_total: 0 }', '"ai.daily_usd_total" must be at least 0.01'],
    ['ai: { daily_usd_total: 100000.01 }', '"ai.daily_usd_total" must be at most 100000'],
    ['ai: { daily_usd_total: 15.005 }', '"ai.daily_usd_total" must have at most 2 decimals (cents)'],
    ['ai: { prices: {} }', '"ai.prices" must be a list of prices (model, from, input, output, cached_input, input_audio, cache_write)'],
    ['ai: { prices: gemini }', '"ai.prices" must be a list of prices (model, from, input, output, cached_input, input_audio, cache_write)'],
    ['ai: { prices: [x] }', '"ai.prices[0]" must be a mapping (model, from, input, output, cached_input, input_audio, cache_write)'],
    [`ai: ${PRICE(`${OK_PRICE}, cache: 0.075`)}`, 'unknown key "ai.prices[0].cache"'],
    [`ai: ${PRICE('from: 2026-09-02, input: 0.75, output: 3.75, cached_input: 0.075')}`, '"ai.prices[0].model" is required'],
    [`ai: ${PRICE('model: claude-x, from: 2026-09-02, input: 0.75, output: 3.75, cached_input: 0.075')}`, MODEL('ai.prices[0].model')],
    [`ai: ${PRICE(`model: ${FLASH}, input: 0.75, output: 3.75, cached_input: 0.075`)}`, '"ai.prices[0].from" is required'],
    [`ai: ${PRICE(`model: ${FLASH}, from: 2026-13-01, input: 0.75, output: 3.75, cached_input: 0.075`)}`, '"ai.prices[0].from" must be a date YYYY-MM-DD (the first UTC day of the price)'],
    [`ai: ${PRICE(`model: ${FLASH}, from: "2026-02-30", input: 0.75, output: 3.75, cached_input: 0.075`)}`, '"ai.prices[0].from" must be a date YYYY-MM-DD (the first UTC day of the price)'],
    [`ai: ${PRICE(`model: ${FLASH}, from: Sept 2, input: 0.75, output: 3.75, cached_input: 0.075`)}`, '"ai.prices[0].from" must be a date YYYY-MM-DD (the first UTC day of the price)'],
    [`ai: ${PRICE(`model: ${FLASH}, from: 20260902, input: 0.75, output: 3.75, cached_input: 0.075`)}`, '"ai.prices[0].from" must be a date YYYY-MM-DD (the first UTC day of the price)'],
    [
      `ai: { prices: [ { ${OK_PRICE} }, { ${OK_PRICE} } ] }`,
      `"ai.prices[1].from" 2026-09-02 must be after 2026-09-02, the ${FLASH} price before it (each model's prices in date order)`,
    ],
    [
      `ai: { prices: [ { ${OK_PRICE.replace('2026-09-02', '2027-01-01')} }, { model: gemini-3-pro-preview, from: 2026-01-01, input: 1, output: 1, cached_input: 1 }, { ${OK_PRICE} } ] }`,
      `"ai.prices[2].from" 2026-09-02 must be after 2027-01-01, the ${FLASH} price before it (each model's prices in date order)`,
    ],
    [`ai: ${PRICE(OK_PRICE.replace('input: 0.75', 'input: 0'))}`, '"ai.prices[0].input" must be more than 0'],
    [`ai: ${PRICE(OK_PRICE.replace('input: 0.75', 'input: -1'))}`, '"ai.prices[0].input" must be more than 0'],
    [`ai: ${PRICE(OK_PRICE.replace('input: 0.75', 'input: 1000.5'))}`, '"ai.prices[0].input" must be at most 1000'],
    [`ai: ${PRICE(OK_PRICE.replace('input: 0.75', 'input: 1.0000001'))}`, '"ai.prices[0].input" must have at most 6 decimals'],
    [`ai: ${PRICE(OK_PRICE.replace('input: 0.75', 'input: "0.75"'))}`, '"ai.prices[0].input" must be a number'],
    [`ai: ${PRICE(OK_PRICE.replace('output: 3.75, ', ''))}`, '"ai.prices[0].output" is required'],
    [`ai: ${PRICE(OK_PRICE.replace(', cached_input: 0.075', ''))}`, '"ai.prices[0].cached_input" is required'],
    [`ai: ${PRICE(OK_PRICE.replace('cached_input: 0.075', 'cached_input: 0.0000001'))}`, '"ai.prices[0].cached_input" must have at most 6 decimals'],
    [`ai: ${PRICE(`${OK_PRICE}, input_audio: 0`)}`, '"ai.prices[0].input_audio" must be more than 0'],
    [`ai: ${manyPrices(41)}`, '"ai.prices" may list at most 40 prices'],
    ['ai: { max_output_tokens: 1023 }', '"ai.max_output_tokens" must be at least 1024'],
    ['ai: { max_output_tokens: 65537 }', '"ai.max_output_tokens" must be at most 65536'],
    ['ai: { max_output_tokens: 32000.5 }', '"ai.max_output_tokens" must be a whole number'],
    ['ai: { context_tokens: 32767 }', '"ai.context_tokens" must be at least 32768'],
    ['ai: { context_tokens: 2097153 }', '"ai.context_tokens" must be at most 2097152'],
    ['ai: { max_request_mb: 101 }', '"ai.max_request_mb" must be at most 100'],
    ['ai: { max_request_mb: 0 }', '"ai.max_request_mb" must be at least 1'],
    ['ai: { max_request_mb: 1.5 }', '"ai.max_request_mb" must be a whole number'],
    ['ai: { concurrency_per_user: 0 }', '"ai.concurrency_per_user" must be at least 1'],
    ['ai: { concurrency_per_user: 17 }', '"ai.concurrency_per_user" must be at most 16'],
    ['ai: { concurrency_total: 0 }', '"ai.concurrency_total" must be at least 1'],
    ['ai: { concurrency_total: 65 }', '"ai.concurrency_total" must be at most 64'],
  ])('refuses %j, naming the key', (line, message) => {
    expect(refusal(`${MIN}${line}\n`)).toBe(message);
  });

  describe('models: several Gemini models (the first is the default)', () => {
    const LIST = 'models: [ { model: gemini-helium }, { model: gemini-4-carbon, thinking: high, note: strongest reasoning } ]';

    it('model and thinking are the first one\'s; a thinking left out is ai.thinking\'s', () => {
      expect(parse(AI(`{ ${LIST} }`)).ai).toEqual({
        ...DEFAULTS,
        model: 'gemini-helium',
        thinking: 'medium',
        models: [{ model: 'gemini-helium', thinking: 'medium' }, { model: 'gemini-4-carbon', thinking: 'high', note: 'strongest reasoning' }],
      });
      const c = parse(AI(`{ thinking: xhigh, ${LIST} }`));
      expect(c.ai).toMatchObject({ thinking: 'xhigh', models: [{ thinking: 'xhigh' }, { thinking: 'high' }] });
      expect(cloudConfigProblem(c)).toBeNull();
      expect(parse(AI('{ models: [ { model: gemini-helium, thinking: minimal } ] }')).ai).toMatchObject({ thinking: 'minimal' });
    });

    it('the single model: key as before: no models in the result, null counts as absent', () => {
      for (const text of [`{ model: ${FLASH} }`, `{ model: ${FLASH}, models: null }`]) {
        const { ai } = parse(AI(text));
        expect(ai).toEqual({ ...DEFAULTS, model: FLASH });
        expect(ai).not.toHaveProperty('models');
      }
      expect(parse(AI(`{ model: null, ${LIST} }`)).ai?.model).toBe('gemini-helium');
    });

    it.each([
      [`model: ${FLASH}, ${LIST}`, '"ai.model" and "ai.models" cannot both be set: list every model in ai.models'],
      ['models: []', '"ai.models" must be a list of 1 to 4 models (model, thinking, note)'],
      ['models: gemini-helium', '"ai.models" must be a list of 1 to 4 models (model, thinking, note)'],
      [`models: [${[1, 2, 3, 4, 5].map((n) => `{ model: gemini-${n} }`).join(', ')}]`, '"ai.models" must be a list of 1 to 4 models (model, thinking, note)'],
      ['models: [gemini-helium]', '"ai.models[0]" must be a mapping (model, thinking, note)'],
      ['models: [ { model: gemini-helium }, { model: gemini-helium } ]', '"ai.models[1].model" gemini-helium is listed twice'],
      ['models: [ { model: gemini-helium, price: 1 } ]', 'unknown key "ai.models[0].price"'],
      ['models: [ { model: claude-x } ]', MODEL('ai.models[0].model')],
      ['models: [ { model: gemini-helium, thinking: max } ]', '"ai.models[0].thinking" must be one of minimal, low, medium, high, xhigh'],
      ['models: [ { model: gemini-helium, note: "" } ]', '"ai.models[0].note" must be a text of 1 to 80 characters without control characters'],
      [`models: [ { model: gemini-helium, note: ${'x'.repeat(81)} } ]`, '"ai.models[0].note" must be a text of 1 to 80 characters without control characters'],
      ['models: [ { model: gemini-helium, note: "a\\u001bb" } ]', '"ai.models[0].note" must be a text of 1 to 80 characters without control characters'],
    ])('refuses %j', (text, message) => {
      expect(() => parse(AI(`{ ${text} }`))).toThrow(new CloudConfigError(message));
    });

    it('a note of 80 characters is fine; aiConfig({models}) takes model and thinking from the first', () => {
      expect(parse(AI(`{ models: [ { model: gemini-helium, note: ${'x'.repeat(80)} } ] }`)).ai?.models?.[0].note).toHaveLength(80);
      const ai = aiConfig({ models: [{ model: 'gemini-4-carbon', thinking: 'high' }] });
      expect(ai).toMatchObject({ model: 'gemini-4-carbon', thinking: 'high' });
      expect(cloudConfigProblem({ ...parse(DEV), ai })).toBeNull();
    });
  });

  describe('local: a model on a computer of the operator (spec §13.17 The local model)', () => {
    const LOCAL = 'model: qwen4-35b-a3b, name: Qwen4 35B, context_tokens: 524288';
    const parsed = { model: 'qwen4-35b-a3b', name: 'Qwen4 35B', contextTokens: 524_288 };
    const MODEL_NAME = '"ai.local.model" must be the name the model server serves (lower-case letters, digits, dots and hyphens; at most 58 characters; not gemini-… or local-…)';
    const NAME = '"ai.local.name" must be a text of 1 to 40 characters without control characters or outer spaces';

    it('reads the block; everything else of ai: is as without it', () => {
      const c = parse(EXAMPLE_AI + '  local:                                # a model on a computer of yours\n    model: qwen4-35b-a3b\n    name: "Qwen4 35B"\n    context_tokens: 524288\n');
      expect(c.ai).toEqual({ ...parse(EXAMPLE_AI).ai, local: parsed });
      expect(cloudConfigProblem(c)).toBeNull();
    });

    it('absent, null or all commented out: no key in the result', () => {
      for (const text of ['{}', '{ local: null }', '{ local: }', '\n  thinking: medium\n  local:\n#   model: x']) {
        const { ai } = parse(AI(text));
        expect(ai).toEqual(DEFAULTS);
        expect(ai).not.toHaveProperty('local');
      }
    });

    it('takes the ends of the ranges', () => {
      const long = 'a'.repeat(58);
      expect(parse(AI(`{ local: { model: ${long}, name: ${'n'.repeat(40)}, context_tokens: 65536 } }`)).ai?.local).toEqual({ model: long, name: 'n'.repeat(40), contextTokens: 65_536 });
      expect(parse(AI('{ local: { model: x, name: Ü, context_tokens: 2097152 } }')).ai?.local).toEqual({ model: 'x', name: 'Ü', contextTokens: 2_097_152 });
    });

    it.each([
      ['5', '"ai.local" must be a mapping (key: value)'],
      ['[x]', '"ai.local" must be a mapping (key: value)'],
      ['{}', '"ai.local.model" is required'],
      [`{ ${LOCAL}, modle: x }`, 'unknown key "ai.local.modle"'],
      // no address, no secret, no setting of version 1's constants
      [`{ ${LOCAL}, url: "http://127.0.0.1:1" }`, 'unknown key "ai.local.url"'],
      [`{ ${LOCAL}, key: secret }`, 'unknown key "ai.local.key"'],
      [`{ ${LOCAL}, users: [a] }`, 'unknown key "ai.local.users"'],
      [`{ ${LOCAL}, thinking: true }`, 'unknown key "ai.local.thinking"'],
      [`{ ${LOCAL}, max_output_tokens: 1024 }`, 'unknown key "ai.local.max_output_tokens"'],
      ['{ name: Q, context_tokens: 65536 }', '"ai.local.model" is required'],
      ['{ model: 3, name: Q, context_tokens: 65536 }', '"ai.local.model" must be a non-empty text'],
      ...['Qwen4', 'org/qwen', 'gemini-3.8-flash', 'local-qwen', '"a b"', 'a'.repeat(59)].map((m) => [`{ model: ${m}, name: Q, context_tokens: 65536 }`, MODEL_NAME] as [string, string]),
      ['{ model: x, context_tokens: 65536 }', '"ai.local.name" is required'],
      [`{ model: x, name: ${'n'.repeat(41)}, context_tokens: 65536 }`, NAME],
      ['{ model: x, name: " Q", context_tokens: 65536 }', NAME],
      ['{ model: x, name: "a\\u001bb", context_tokens: 65536 }', '"ai.local.name" contains a control character'],
      ['{ model: x, name: "a\\nb", context_tokens: 65536 }', '"ai.local.name" contains a control character'],
      ...['Qwen 500B', 'Qwen Rate Limit', 'Too Many Tokens', '"\\udc500"'].map((n) => [`{ model: x, name: ${n}, context_tokens: 65536 }`, '"ai.local.name" must not hold words or digits that make OpenCode repeat or compact a request (such as 429, 500 or "timeout"): refusals name the model'] as [string, string]),
      ['{ model: x, name: Q }', '"ai.local.context_tokens" is required'],
      ['{ model: x, name: Q, context_tokens: 65535 }', '"ai.local.context_tokens" must be at least 65536'],
      ['{ model: x, name: Q, context_tokens: 2097153 }', '"ai.local.context_tokens" must be at most 2097152'],
      ['{ model: x, name: Q, context_tokens: 65536.5 }', '"ai.local.context_tokens" must be a whole number'],
      ['{ model: x, name: Q, context_tokens: "65536" }', '"ai.local.context_tokens" must be a number'],
    ])('refuses %j, naming the key', (text, message) => {
      expect(() => parse(AI(`{ local: ${text} }`))).toThrow(new CloudConfigError(message));
    });

    it('cloudConfigProblem holds one built in code to the same rules', () => {
      const problem = (local: unknown) => cloudConfigProblem({ ...parse(DEV), ai: aiConfig({ local } as Partial<AiConfig>) });
      expect(problem(parsed)).toBeNull();
      expect(problem(undefined)).toBeNull();
      const shape = '"ai.local" must be a mapping (model, name, contextTokens)';
      for (const v of [null, 'x', [], 5]) expect(problem(v), JSON.stringify(v)).toBe(shape);
      for (const model of [undefined, 'gemini-x', 'local-x', 'A']) expect(problem({ ...parsed, model })).toBe(MODEL_NAME);
      for (const name of [undefined, '', ' x', 'a\nb', 'n'.repeat(41)]) expect(problem({ ...parsed, name })).toBe(NAME);
      expect(problem({ ...parsed, name: 'Qwen 500B' })).toContain('"ai.local.name" must not hold');
      for (const contextTokens of [undefined, '65536', 65_535, 65_536.5, 2_097_153, Number.NaN]) expect(problem({ ...parsed, contextTokens })).toBe('"ai.local.context_tokens" must be a whole number from 65536 to 2097152');
    });
  });

  it('cache_write: optional, in pico-USD; the price of the day changes at 2027-01-12', () => {
    const helium = (rest: string) => `{ model: gemini-helium, ${rest}, input: 1.5, output: 7.5, cached_input: 0.075 }`;
    const { prices } = parse(AI(`{ prices: [ ${helium('from: 2026-12-18')}, ${helium('from: 2027-01-12, cache_write: 1.875')} ] }`)).ai!;
    expect(prices[0]).not.toHaveProperty('cacheWritePico');
    expect(prices[1].cacheWritePico).toBe(1_875_000);
    expect(priceFor(prices, 'gemini-helium', '2027-01-11')).toBe(prices[0]);
    expect(priceFor(prices, 'gemini-helium', '2027-01-12')).toBe(prices[1]);
    expect(parse(AI(`{ prices: [ ${helium('from: 2026-12-18, cache_write: null')} ] }`)).ai!.prices[0]).not.toHaveProperty('cacheWritePico');
    expect(() => parse(AI(`{ prices: [ ${helium('from: 2026-12-18, cache_write: 0')} ] }`))).toThrow('"ai.prices[0].cache_write" must be more than 0');
    expect(aiPrice({ model: FLASH, from: '2026-09-02', input: 0.75, output: 3.75, cachedInput: 0.075, cacheWrite: 0.9375 })).toEqual({ ...P2026, cacheWritePico: 937_500 });
  });

  describe('cloudConfigProblem holds an ai configuration built in code (the harness, halugraph-cloud dev) to the same rules', () => {
    const base = () => parse(EXAMPLE_AI);
    const withAi = (over: Record<string, unknown>) => ({ ...base(), ai: { ...base().ai!, ...over } as AiConfig });
    const PRO = { ...P2026, model: 'gemini-3-pro-preview' };

    it('off (null or absent), the parsed one and aiConfig() pass; tests may use smaller limits and budgets, never larger ones', () => {
      expect(cloudConfigProblem({ ...base(), ai: null })).toBeNull();
      expect(cloudConfigProblem({ ...base(), ai: undefined })).toBeNull();
      expect(cloudConfigProblem(base())).toBeNull();
      expect(cloudConfigProblem({ ...parse(DEV), ai: aiConfig() })).toBeNull();
      expect(cloudConfigProblem(withAi({ maxRequestBytes: 1024, dailyBudgetMicroUsd: 1, totalBudgetMicroUsd: 1, concurrencyPerUser: 1, concurrencyTotal: 1, prices: [] }))).toBeNull();
      expect(cloudConfigProblem(withAi({ prices: [PRO, P2026, P2027] }))).toBeNull();
    });

    it.each([
      ['not an object', 'on', '"ai" must be a halugraph AI configuration (access, dailyBudgetMicroUsd, totalBudgetMicroUsd, model, thinking, models?, upstreamIp, prices, maxOutputTokens, contextTokens, maxRequestBytes, concurrencyPerUser, concurrencyTotal)'],
      ['another access', { access: 'all' }, '"ai.access" must be one of everyone, acl'],
      ['a float budget', { dailyBudgetMicroUsd: 5.5 }, '"ai.daily_usd_per_user" must be whole micro-USD from 0 to 1000000000 (dailyBudgetMicroUsd)'],
      ['a negative budget', { dailyBudgetMicroUsd: -1 }, '"ai.daily_usd_per_user" must be whole micro-USD from 0 to 1000000000 (dailyBudgetMicroUsd)'],
      ['more than $1000 a user', { dailyBudgetMicroUsd: 1_000_000_001 }, '"ai.daily_usd_per_user" must be whole micro-USD from 0 to 1000000000 (dailyBudgetMicroUsd)'],
      ['a budget as text', { dailyBudgetMicroUsd: '5000000' }, '"ai.daily_usd_per_user" must be whole micro-USD from 0 to 1000000000 (dailyBudgetMicroUsd)'],
      ['no total', { totalBudgetMicroUsd: 0 }, '"ai.daily_usd_total" must be whole micro-USD from 1 to 100000000000 (totalBudgetMicroUsd)'],
      ['a float total', { totalBudgetMicroUsd: 1.5 }, '"ai.daily_usd_total" must be whole micro-USD from 1 to 100000000000 (totalBudgetMicroUsd)'],
      ['a NaN total', { totalBudgetMicroUsd: Number.NaN }, '"ai.daily_usd_total" must be whole micro-USD from 1 to 100000000000 (totalBudgetMicroUsd)'],
      ['an unknown thinking', { thinking: 'max' }, '"ai.thinking" must be one of minimal, low, medium, high, xhigh'],
      ['no model in a list', { models: [] }, '"ai.models" must be a list of 1 to 4 models (model, thinking, note)'],
      ['a first model that is not the default', { models: [{ model: 'gemini-helium', thinking: 'medium' }] }, '"ai.models[0]" must be the default model: the same as "ai.model" and "ai.thinking"'],
      ['a first model with another thinking', { models: [{ model: FLASH, thinking: 'xhigh' }] }, '"ai.models[0]" must be the default model: the same as "ai.model" and "ai.thinking"'],
      ['a listed model without a thinking', { models: [{ model: FLASH }] }, '"ai.models[0].thinking" must be one of minimal, low, medium, high, xhigh'],
      ['a model listed twice', { models: [{ model: FLASH, thinking: 'medium' }, { model: FLASH, thinking: 'medium' }] }, `"ai.models[1].model" ${FLASH} is listed twice`],
      ['a note with a line break', { models: [{ model: FLASH, thinking: 'medium', note: 'a\nb' }] }, '"ai.models[0].note" must be a text of 1 to 80 characters without control characters'],
      ['a zero cache write price', { prices: [{ ...P2026, cacheWritePico: 0 }] }, '"ai.prices[0].cache_write" must be whole pico-USD per token from 1 to 1000000000 (cacheWritePico)'],
      ['another upstream', { upstreamIp: 'v6' }, '"ai.upstream_ip" must be one of ipv6, ipv4'],
      ['a model path', { model: 'models/gemini-3.8-flash' }, MODEL('ai.model')],
      ['prices that are no list', { prices: {} }, '"ai.prices" must be a list of prices (model, from, inputPico, outputPico, cachedInputPico, audioInputPico)'],
      ['41 prices', { prices: Array.from({ length: 41 }, (_, i) => ({ ...P2026, from: `2026-01-${String(1 + (i % 28)).padStart(2, '0')}`, model: `gemini-${i < 28 ? 'a' : 'b'}` })) }, '"ai.prices" may list at most 40 prices'],
      ['a price that is no object', { prices: [null] }, '"ai.prices[0]" must be a price (model, from, inputPico, outputPico, cachedInputPico, audioInputPico)'],
      ['a price of a bad model', { prices: [{ ...P2026, model: 'claude-x' }] }, MODEL('ai.prices[0].model')],
      ['a from that is no day', { prices: [{ ...P2026, from: '2026-02-30' }] }, '"ai.prices[0].from" must be a date YYYY-MM-DD (the first UTC day of the price)'],
      ['a float price', { prices: [{ ...P2026, inputPico: 7.5 }] }, '"ai.prices[0].input" must be whole pico-USD per token from 1 to 1000000000 (inputPico)'],
      ['a zero price', { prices: [{ ...P2026, cachedInputPico: 0 }] }, '"ai.prices[0].cached_input" must be whole pico-USD per token from 1 to 1000000000 (cachedInputPico)'],
      ['no audio price', { prices: [{ ...P2026, audioInputPico: undefined }] }, '"ai.prices[0].input_audio" must be whole pico-USD per token from 1 to 1000000000 (audioInputPico)'],
      ['a price above $1000', { prices: [{ ...P2026, outputPico: 1_000_000_001 }] }, '"ai.prices[0].output" must be whole pico-USD per token from 1 to 1000000000 (outputPico)'],
      ['unsorted prices', { prices: [P2027, P2026] }, '"ai.prices[1]" must come after "ai.prices[0]": prices sorted by model, then from, each (model, from) once'],
      ['a price twice', { prices: [P2026, P2026] }, '"ai.prices[1]" must come after "ai.prices[0]": prices sorted by model, then from, each (model, from) once'],
      ['models unsorted', { prices: [P2026, PRO] }, '"ai.prices[1]" must come after "ai.prices[0]": prices sorted by model, then from, each (model, from) once'],
      ['too few output tokens', { maxOutputTokens: 1000 }, '"ai.max_output_tokens" must be a whole number from 1024 to 65536'],
      ['a fraction of a token', { maxOutputTokens: 32000.5 }, '"ai.max_output_tokens" must be a whole number from 1024 to 65536'],
      ['a context of 1', { contextTokens: 1 }, '"ai.context_tokens" must be a whole number from 32768 to 2097152'],
      ['too large a request', { maxRequestBytes: 100 * MIB + 1 }, '"ai.max_request_mb" must be whole bytes from 1 to 104857600 (maxRequestBytes)'],
      ['no request at all', { maxRequestBytes: 0 }, '"ai.max_request_mb" must be whole bytes from 1 to 104857600 (maxRequestBytes)'],
      ['no concurrency', { concurrencyPerUser: 0 }, '"ai.concurrency_per_user" must be a whole number from 1 to 16'],
      ['too much concurrency', { concurrencyTotal: 65 }, '"ai.concurrency_total" must be a whole number from 1 to 64'],
    ])('%s', (_name, over, message) => {
      const c = typeof over === 'string' ? ({ ...base(), ai: over as never } as CloudConfig) : withAi(over);
      expect(cloudConfigProblem(c)).toBe(message);
    });
  });

  it('aiPrice: a price in cloud.yaml units (USD per 1M tokens) as AiPrice, held to the same rules (the harness, halugraph-cloud dev)', () => {
    expect(aiPrice({ model: FLASH, from: '2026-09-02', input: 0.75, output: 3.75, cachedInput: 0.075 })).toEqual(P2026);
    expect(aiPrice({ model: FLASH, from: '2026-09-02', input: 0.75, output: 3.75, cachedInput: 0.075, inputAudio: 1 })).toEqual({ ...P2026, audioInputPico: 1_000_000 });
    expect(cloudConfigProblem({ ...parse(DEV), ai: aiConfig({ prices: [aiPrice({ model: FLASH, from: '2026-09-02', input: 0.75, output: 3.75, cachedInput: 0.075 })] }) })).toBeNull();
    for (const [bad, message] of [
      [{ input: 0 }, '"ai.prices[0].input" must be more than 0'],
      [{ output: 1.0000001 }, '"ai.prices[0].output" must have at most 6 decimals'],
      [{ from: '2026-13-01' }, '"ai.prices[0].from" must be a date YYYY-MM-DD (the first UTC day of the price)'],
      [{ model: 'claude-x' }, MODEL('ai.prices[0].model')],
    ] as const) {
      expect(() => aiPrice({ model: FLASH, from: '2026-09-02', input: 0.75, output: 3.75, cachedInput: 0.075, ...bad }), message).toThrow(new CloudConfigError(message));
    }
  });
});

describe('the disk quota of a new deployment (spec §13.9)', () => {
  const root = path.join(__dirname, '..', '..');
  const shipped = () => fs.readFile(path.join(root, 'deploy', 'ornio', 'cloud.yaml'), 'utf8');

  it('the shipped cloud.yaml gives 5 GB', async () => {
    const c = parse((await shipped()).replace('Iv23…', 'Iv23liAbCdEf0123456789'));
    expect(c.limits.quotaGb).toBe(5);
    expect(c.limitsMax.quotaGb).toBe(200);
  });

  it('a file without limits.quota_gb still gives 50: a running deployment does not change', () => {
    expect(parse(MIN).limits.quotaGb).toBe(50);
    expect(parse(`${MIN}limits: { cpus: 2 }\n`).limits.quotaGb).toBe(50);
  });

  it('the example of spec §13.9 is the shipped file, word for word', async () => {
    const spec = await fs.readFile(path.join(root, 'docs', 'spec.md'), 'utf8');
    const at = spec.indexOf('**`/etc/halugraph/cloud.yaml`**');
    expect(at).toBeGreaterThan(0);
    const start = spec.indexOf('```yaml\n', at) + '```yaml\n'.length;
    expect(spec.slice(start, spec.indexOf('```', start))).toBe(await shipped());
  });
});

describe('assistants: (spec §13.9, §13.19)', () => {
  const assistants = (body: string, head = MIN) => parse(`${head}assistants:${body}\n`).assistants;

  it('is off without the block', () => {
    expect(parse(MIN).assistants).toBeUndefined();
    expect(assistants('')).toBeUndefined();
  });

  it('names assistants of the table and rows of its own', () => {
    expect(assistants(' { clients: [claude, chatgpt] }')).toEqual({ clients: ['claude', 'chatgpt'], extra: [] });
    expect(assistants(' { extra: [{ name: My App, redirect: "https://example.com/cb" }] }')).toEqual({ clients: [], extra: [{ name: 'My App', redirect: 'https://example.com/cb' }] });
  });

  it.each([
    [' {}', /names no assistant/],
    [' { clients: [] }', /names no assistant/],
    [' yes', /"assistants"/],
    [' { clients: [gemini] }', /"gemini" is not known/],
    [' { clients: [local] }', /development only/],
    [' { client: [claude] }', /assistants\.client/],
    [' { extra: [{ name: a, redirect: "http://example.com/cb" }] }', /https/],
    [' { extra: [{ name: a, redirect: "https://example.com/cb", secret: x }] }', /secret/],
  ])('refuses %j at the start', (body, message) => {
    expect(refusal(`${MIN}assistants:${body}\n`)).toMatch(message);
  });

  it('is checked again when the gateway starts', () => {
    expect(cloudConfigProblem({ ...parse(MIN), assistants: { clients: [], extra: [] } })).toMatch(/names no assistant/);
  });
});

describe('signup: (spec §13.3 Sign-up with a CD-Key, §13.9)', () => {
  const PW = `${MIN}auth: password\n`;
  const signup = (body: string) => parse(`${PW}signup:${body}\n`).signup;

  it('is off without the block, and on with the defaults', () => {
    expect(parse(PW).signup).toBeNull();
    expect(signup('')).toBeNull();
    expect(signup(' {}')).toEqual({ open: true, limits: { quotaGb: 5 }, reservedLogins: [] });
    expect(signup(' {}')).toEqual(signupConfig());
  });

  it('reads every key', () => {
    expect(
      signup(' { open: false, quota_gb: 7, cpus: 0.5, memory_gb: 4, pids: 512, max_projects: 3, max_running_projects: 2, net_down_mbit: 50, net_up_mbit: 10, publish: false, ai_daily_usd: 1.25, reserved_logins: [Press, jobs] }'),
    ).toEqual({
      open: false,
      limits: { quotaGb: 7, cpus: 0.5, memoryGb: 4, pids: 512, maxProjects: 3, maxRunningProjects: 2, netDownMbit: 50, netUpMbit: 10 },
      publish: false,
      aiDailyUsd: 1.25,
      reservedLogins: ['press', 'jobs'],
    });
    expect(signup(' { ai_daily_usd: default }')!.aiDailyUsd).toBe('default');
    expect(signup(' { ai_daily_usd: 0 }')!.aiDailyUsd).toBe(0);
  });

  it('needs auth: password', () => {
    expect(refusal(`${MIN}signup: {}\n`)).toBe(SIGNUP_AUTH_PROBLEM);
    expect(cloudConfigProblem({ ...parse(MIN), signup: signupConfig() })).toBe(SIGNUP_AUTH_PROBLEM);
    expect(SIGNUP_AUTH_PROBLEM).toBe('"signup" needs auth: password (with auth: github the ACL names who may sign in)');
  });

  it("refuses unknown keys, wrong values and limits outside the ACL's bounds, with the key's path", () => {
    const bad: [string, RegExp][] = [
      [' yes', /"signup"/],
      [' { quota: 5 }', /signup\.quota/],
      [' { role: admin }', /signup\.role/],
      [' { open: 1 }', /signup\.open/],
      [' { quota_gb: 0 }', /"signup\.quota_gb" must be a whole number between 1 and 200/],
      [' { quota_gb: 201 }', /signup\.quota_gb/],
      [' { quota_gb: 2.5 }', /signup\.quota_gb/],
      [' { quota_gb: "5" }', /signup\.quota_gb/],
      [' { memory_gb: 0.01 }', /signup\.memory_gb/],
      [' { pids: 63 }', /signup\.pids/],
      [' { net_up_mbit: 501 }', /signup\.net_up_mbit/],
      [' { publish: 1 }', /signup\.publish/],
      [' { ai_daily_usd: 1.234 }', /signup\.ai_daily_usd.*2 decimals/],
      [' { ai_daily_usd: "1" }', /signup\.ai_daily_usd/],
      [' { reserved_logins: press }', /signup\.reserved_logins/],
      [' { reserved_logins: [123] }', /signup\.reserved_logins/],
      [' { reserved_logins: ["a b"] }', /signup\.reserved_logins/],
      [` { reserved_logins: [${Array.from({ length: 201 }, (_, i) => `a${i}`).join(', ')}] }`, /at most 200/],
    ];
    for (const [body, re] of bad) expect(refusal(`${PW}signup:${body}\n`), body).toMatch(re);
    expect(refusal(`${PW}limits_max: { quota_gb: 50 }\nsignup: { quota_gb: 60 }\n`)).toMatch(/between 1 and 50/);
  });

  it('holds a configuration built in code to the same rules', () => {
    const c = parse(PW);
    const problem = (s: unknown) => cloudConfigProblem({ ...c, signup: s as CloudConfig['signup'] });
    expect(problem(signupConfig())).toBeNull();
    expect(problem({})).toMatch(/signup/);
    expect(problem(signupConfig({ limits: {} as never }))).toMatch(/quota_gb/);
    expect(problem(signupConfig({ limits: { quotaGb: 5, pids: 1 } }))).toMatch(/pids/);
    expect(problem(signupConfig({ aiDailyUsd: 5000 }))).toMatch(/ai_daily_usd/);
    expect(problem(signupConfig({ publish: 'no' as never }))).toMatch(/publish/);
    expect(problem(signupConfig({ reservedLogins: ['Press'] }))).toMatch(/reserved_logins/);
  });

  it("the commented example in the shipped file is valid with auth: password", async () => {
    const shipped = await fs.readFile(path.join(__dirname, '..', '..', 'deploy', 'ornio', 'cloud.yaml'), 'utf8');
    const lines = shipped.split('\n');
    const at = lines.findIndex((l) => l.startsWith('# signup:'));
    const block = lines.slice(at).filter((l, i, all) => i < all.findIndex((x) => !x.startsWith('#')));
    expect(block.length).toBe(6);
    const text = shipped.replace('Iv23…', 'Iv23liAbCdEf0123456789').replace(/^auth: github/m, 'auth: password').replace(block.join('\n'), block.map((l) => l.replace(/^# /, '')).join('\n'));
    expect(parse(text).signup).toEqual({ open: true, limits: { quotaGb: 5 }, aiDailyUsd: 1, reservedLogins: [] });
    // its options stay comments: whoever uncomments the block as the runbook says does not turn publishing off
    expect(block.map((l) => l.slice(2)).filter((l) => /^  # (publish|reserved_logins):/.test(l))).toHaveLength(2);
  });
});

describe('brand: (spec §13.18 Brands)', () => {
  it('is an absolute folder, and nothing at all without the key', () => {
    expect(parse(MIN)).not.toHaveProperty('brandDir');
    expect(parse(`${MIN}brand:\n`)).not.toHaveProperty('brandDir');
    expect(parse(`${MIN}brand: /opt/sample brand/current\n`).brandDir).toBe('/opt/sample brand/current');
  });

  it('refuses a relative path, a number and a mapping; the folder itself is not looked at here', () => {
    expect(refusal(`${MIN}brand: sample\n`)).toMatch(/"brand" must be an absolute path/);
    expect(refusal(`${MIN}brand: 7\n`)).toMatch(/"brand"/);
    expect(refusal(`${MIN}brand: { name: x }\n`)).toMatch(/"brand"/);
    expect(cloudConfigProblem({ ...parse(MIN), brandDir: 'sample' })).toMatch(/"brand" must be an absolute path/);
  });
});
