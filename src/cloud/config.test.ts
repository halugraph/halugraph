import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { HALUGRAPH_VERSION } from '../shared/version';
import { DEFAULT_DOWNLOAD_GB_PER_DAY, MAX_DOWNLOAD_GB_PER_DAY, MAX_ZIP_UPLOAD_MB } from '../shared/zipRules';
import { CloudConfigError, cloudConfigProblem, downloadBytesPerDay, INERT_GITHUB, isLoopbackHost, loadCloudConfig, loadGatewaySecrets, parseCloudConfig, publishConfig, releaseName, resolveListenPort, sameSite, zipUploadMaxBytes } from './config';
import type { CloudConfig } from './contracts';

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
