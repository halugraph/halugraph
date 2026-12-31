/**
 * `halugraph-cloud doctor [--json] [--slow] [--no-probe] [--config <cloud.yaml>]` (spec §13.9): checks a docker
 * deployment and names the fix of every finding. Exit 0 all pass, 2 warnings only, 1 any failure.
 *
 * Checks: configuration; the ACL file (owner, mode, schema); the credentials (present, root, 0400; the gateway's
 * secrets parse); the GitHub App (a JWT call to `GET /app`, the client id / secret pair; the callback URL is
 * listed for a manual check); Docker (Engine ≥ 25, API ≥ 1.44, runc with the November 2025 fixes, cgroup v2
 * controllers, AppArmor, the named runtime, live-restore); the uid range wsd accepts against /etc/passwd and
 * /etc/subuid; the slice; the firewall (asked of wsd on its admin socket: wsd holds the snapshot of the rules it
 * installed); *(round 6)* volume maintenance under way (wsd's `ping` on the same socket: each row `#seq verb since`,
 * and `stopping` while wsd waits for it, warn — a reboot or poweroff is forced after 30 min and would cut a
 * `resize2fs` short); *(spec §13.4)* `blocked-hosts` (each name of `firewall.extra_blocked_hosts` as wsd's
 * `firewall_check` reports it, with its addresses and their age, against `iptables -S HLG-HOSTS` / `-S HLG-FWD` in
 * order: an address not dropped, `HLG-HOSTS` out of order or holding a rule that is not wsd's (firewall.ts
 * `hostsChainProblems`), `HLG-FWD` not jumping to it first, or a name wsd does not know fails; a failed, stale or
 * missing lookup, a name that blocks nothing, more than 8 addresses, a resolver that failed, or an address doctor's own
 * lookup — `lookupBlockedHost`, the host's resolver and `docker.dns` like wsd — gives that `HLG-HOSTS` does not drop
 * warns), `net-modules` (`tc -V`, `modprobe -n` of `NET_MODULES`, and for an uplink cap `nsenter --version`,
 * `docker.runtime: runc`, `accept_source_route` 0 and no loopback `docker.dns` — only what the configured caps need:
 * cloud.yaml's `limits`, the ACL's overrides and the running workspaces' labels, `netCapsNeeded`; `limits_max` is never a
 * cap) and `net-limits` (every running workspace's bridge, and while its container runs the container's `eth0` inside
 * its network namespace after the netns proof, against the caps it is labelled with; per direction, a workspace started
 * before a cap cloud.yaml sets — or, with no ACL override of it, at another rate — warns; an uplink missing within 30 s
 * of the container's start warns) — each skipped while nothing is configured; the probe workspace installs and checks
 * both trees (`probe:net-limits`: its own bridge, and its target container's `eth0` after the container started — this
 * host's real `tc` against the parser; cloud.yaml's caps, else 100 / 20; a direction fails when a cap of it is
 * configured, else warns); the store (allocated vs budget, free space); the mount folder (root 0700, also its parent: no host
 * account traverses into a home) and updatedb's PRUNEPATHS (no root walker in a user's volume); memory; TLS (certificate names and
 * expiry, a handshake without the client certificate fails); *(spec §13.14)* the release's editor screenshot (`og-file`:
 * `<app>/og/` — `source` `shot`, else a warning naming the release the picture comes from with the `release.sh --og`
 * fix; none, a missing picture or no 2× picture warn, past 300 000 bytes warns (WhatsApp); root-owned, readable by
 * others, `og/` and the release folder traversable, else a failure; the picture read without following links and sized
 * by `sniffAsset`); end to end through Cloudflare (`/_/health` with this version, `cf-ray` and `X-Robots-Tag`, the cache
 * never `HIT`s it; `e2e-public`: the landing page signed out is 200, indexable — no `X-Robots-Tag` —, has its canonical,
 * exactly one JSON-LD block and no other `<script`, no `/cdn-cgi/` — a Cloudflare feature that injects into pages —,
 * and the `og:image` `<P>/_/og/editor-<16 hex>.png` when a picture is installed; robots.txt is **evaluated**
 * (`robotsVerdict`, RFC 9309) for `*` and the link-preview bots: `/` and the picture allowed, `/_/api/me` not, a
 * `Sitemap:` line — lines the gateway did not write are named, never a warning (Cloudflare's managed robots.txt is the
 * owner's choice);
 * sitemap.xml lists the landing page; `e2e-og`: the landing page's `og:image` fetched twice — a 1200 × 630 PNG,
 * immutable, `Cross-Origin-Resource-Policy: cross-origin`, no `X-Robots-Tag`; warn when its hash is not this release's
 * picture or the second fetch is not a Cloudflare `HIT`; `e2e-preview`: a random preview host reaches the gateway —
 * its 401 "open this preview from halugraph" page (owner-only previews; a 404 from an older gateway) — and its
 * robots.txt disallows `/`, also behind Cloudflare's managed robots.txt, which the gateway's `Disallow: /*` outranks);
 * *(installers, spec §13.14 Downloads)* `downloads`: `<app>/dist/downloads/` read as the gateway reads it
 * (`gateway/downloads.ts` `readDownloads`: a signature by a trusted key, every file's size and SHA-256, this release) —
 * pass names the release, seq, key and files; none warns (the landing page shows no downloads); refused fails;
 * and a probe workspace (two containers with the workspace options) that must not reach the
 * host, the LAN, the other probe or port 25, must reach api.github.com and DNS, and must show no /dev/nv*, CapEff 0,
 * NoNewPrivs 1, Seccomp 2, its own uid, a read-only /usr, and a failing mount / unshare -U.
 *
 * *(brands, spec §13.18)* `brand`, only while cloud.yaml names a pack: fails for one the gateway would not start with or could not
 * read (owner, modes, also of every folder above it, and the places the units hide); warns for everything it leaves out or makes up. `og-file` is then skipped: the pack's picture counts.
 * `brand-agents`, only for a pack with `agents`: which AIs it offers; fails when the only one is the site's own and that is off, warns
 * when it is off beside others and when `ai:` is there for nothing (the `ai-*` checks are then skipped; the broker is still asked, and one
 * that is on fails: it runs with an older list).
 *
 * *(spec §13.3 Sign-up with a CD-Key)* Skipped without `signup:` in cloud.yaml, except the last. What the accounts file holds comes from
 * a child that dropped root (`auth/access.ts` `signupFacts`); doctor itself only lstats it (`signupFindings`, pure):
 * * `signup-config` — warns for a quota below 3 GB, no `ai_daily_usd` while `ai.access: everyone`, and a reserved login
 *   that is an account; * `signup-store` — fails for a file that is not regular, has the wrong owner or can be read by others, is
 *   damaged or newer, or a child that failed; warns for a login with a password in the ACL as well (and the volume it would grow
 *   to), and an ACL admin without a password who signed up; * `signup-capacity` — warns when the unused keys do not fit
 *   the store's budget or its free disk; * `signup-off` — accounts exist but cloud.yaml has no `signup:`.
 *   `facts.signup = {open, batches, keys, accounts, blocked, deleted}` (counts only).
 *
 * *(assistants, spec §13.19)* `assistants-metadata`, `assistants-mcp`, `assistants-sign-in`, `assistants-network`, `assistants-dir`: the user's own assistants,
 * each skipped without `assistants:` in cloud.yaml (`assistants/doctorChecks.ts`, which describes them); `facts.assistants = {clients, extra, connections}`.
 *
 * *(spec §13.13)* Published sites, each skipped with "publish_domain unset" while publishing is off:
 * * `publish-config` — "publishing on <d>: access, N users may publish (ACL entries the access lets publish whose login
 *   can be a host), M sites, X MB"; warns with `access: everyone` (until <d> is on the Public Suffix List in stable
 *   browsers every user's site is one site — expected on ornio by the host owner's decision; *(featured)* while
 *   `featured.json` holds pins it adds that the Featured page shows works under <d> itself) and for GitHub ACL entries
 *   without `id` (a GitHub rename picks the host);
 * * `tls-publish` — `origin-<d>.pem` names `<d>` and `*.<d>`, expiry as the other certificates;
 * * `aop-publish` — a handshake to `<d>` without the client certificate fails (AOP) or gets Apache's 403 (the ranges
 *   variant), **and** the certificate presented is `origin-<d>.pem` (`tlsPeer` returns its fingerprint: the
 *   `default-ssl` catch-all answering for `<d>` fails — checked first, so a catch-all that answers is named as the
 *   cause, not a missing `SSLVerifyClient`); a handshake that ended before any certificate warns;
 * * `e2e-publish-apex` — `GET https://<d>/`, no redirects followed, `cf-ray` on every answer. *(featured, spec §13.16)*
 *   Either a **302** to `<public_url>/` — a warning when `featured.json` holds pins and `publishing.max_featured` is
 *   not 0 ("N pins, none shown"); or a **200**, the Featured page: `text/html`, `cache-control: no-cache`, an ETag,
 *   `clear-site-data: "cookies"`, a CSP with `frame-src` whose `script-src` is exactly the hashes of the page's
 *   executable inline scripts (`inlineScripts`: never the `application/ld+json` block's — workspace text),
 *   `x-frame-options: DENY`, no `set-cookie` or `x-robots-tag`, no `/cdn-cgi/` in the body, never a Cloudflare `HIT`,
 *   and pins in `featured.json`; its first `/_/featured/` picture fetched twice (200 `image/*`, never a `HIT`); or a
 *   **503**, a warning (the gateway can't tell which works to show: the site storage or the ACL). And
 *   `GET https://www.<d>/` → 302 to `<public_url>/`;
 * * `e2e-publish-site` — `GET https://doctor.<d>/hlg-cache-probe.js` twice: 200, `cache-control: no-cache` exactly, the
 *   same ETag, never `cf-cache-status: HIT`, `cf-ray`, no `set-cookie`, `nosniff`;
 * * `sites-dir` — `data_dir/sites` a folder (lstat: not a link), owned like `data_dir`, 0700 (missing: a warning, the
 *   gateway makes it); `index.json`, `blocks.json` and *(featured)* `featured.json` (when present; valid by
 *   `featuredTextProblem` of gateway/featuredFile.ts) opened `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` (`readGatewayFile`: a
 *   link is not followed, a FIFO not waited on), `fstat` a regular file ≤ 64 MiB, valid (`sitesIndexSummary`,
 *   `sitesBlocksProblem`, which end with the site store's own check — `siteIndexTextProblem` / `siteBlocksTextProblem`
 *   of gateway/sites.ts — so the doctor fails exactly what the gateway would refuse to serve; a problem never quotes the
 *   file, and the content is never printed); a missing index while `v/`
 *   holds snapshots fails (damaged storage, the fix `sites rebuild-index`); free space below `store.host_min_free_gb`
 *   or free inodes below `2 × max_site_files + 10 000` warn. Manifests are never read; the quarantined snapshots' bytes
 *   are lstat sizes (`treeBytes`, links never followed, versions only of 24 hex). `doctor --json` adds
 *   `facts.publish = {domain, access, users, sites, bytes, quarantinedBytes, dataDirFreeBytes, dataDirFreeInodes,
 *   featured}` (*(featured)* the pins in `featured.json`: 0 without the file, null while it is damaged).
 *
 * *(halugraph AI, spec §13.17 doctor)* Each skipped with "no ai: in cloud.yaml" while cloud.yaml has no `ai:`;
 * doctor never calls Google and never prints the key (nor any part of it):
 * * `ai-config` — each model with its thinking and today's price, access, the budgets, `upstream_ip`; no price for any of them
 *   today fails (the broker is off); its warnings are at `aiConfigFinding` (pure); `daily_usd_per_user: 0` skips it (off for everyone);
 * * `ai-service` — `/etc/systemd/system/halugraph-ai.service` installed (else a warning), `systemctl is-active` /
 *   `is-enabled`, the installed unit against the release's (as release.sh's note);
 * * `cred:gemini-api-key` — `/etc/halugraph/credentials/gemini-api-key`: missing fails while the unit is enabled (it
 *   cannot start), else warns; not a regular root 0400 file fails (and is not read); empty, a control character or
 *   more than 512 bytes after trimming fails (`geminiKeyProblem`, the broker's rules); while the unit runs, its loaded
 *   copy `/run/credentials/halugraph-ai.service/gemini-api-key` exists;
 * * `ai-broker` — `hello` on `/run/halugraph-ai/control.sock` (the broker's own socket; `DoctorDeps.aiControl`,
 *   `aiControlLine`): on passes with its models and day; off, no answer, other models than
 *   cloud.yaml offers that day or another release warn;
 * * `ai-groups` — `/etc/group` and `/etc/passwd`: group `halugraph-ai` lists `halugraph`, user `halugraph-ai` exists and
 *   is not in group `halugraph` (the broker never reaches wsd.sock); the running gateway's `/proc/<MainPID>/status`
 *   holds the group (else a warning: restart it);
 * * `ai-run-dir` — **lstat only**: wsd's run folder 0751 root:halugraph (else a warning), its `ws/` 0711 root:root
 *   (missing, or without others-x, fails), `/etc/tmpfiles.d/halugraph.conf` as released; per running workspace
 *   (wsd's `status`, `DoctorDeps.wsdStatus`: numbers only, never keys) `ws/<n>/ai` a folder 0710 owned by user
 *   halugraph-ai with the group of the workspace's gid, `uid_base + n` (else a warning: an older wsd, or a start before
 *   the user existed — restarts get it), `ai/gemini.sock` lstat'ed only through a real folder (a link is
 *   reported, never followed) and a LISTEN entry for it in `/proc/net/unix` (`unixListeners`; never a connect);
 * * `ai-ipv6` (`upstream_ip: ipv6`; skipped for ipv4) — `getent ahostsv6 generativelanguage.googleapis.com` gives a real
 *   IPv6 address (`ahostsV6Addresses`: glibc maps an IPv4-only name to `::ffff:`) and `ip -6 route show default`
 *   prints a route, else fails: DNS and the routing table only;
 * * `ai-usage` — `/var/lib/halugraph-ai` halugraph-ai 0700; no `usage-*.json` of a newer schema (read
 *   `O_NOFOLLOW | O_NONBLOCK`); today's `usage-<day>.damaged-<n>.json` warns (the day is closed).
 * * `ai-local` (skipped without `ai.local`) — **lstat only**: `/run/halugraph-local` 0770 halugraph-ai:halugraph-local, nobody but
 *   the tunnel's account in that group (the gateway's user least of all), `llm.sock` a socket the broker can open, not a
 *   link: else it fails. A missing account, folder or socket, and any last known state of the broker's (from `ai-broker`'s
 *   `hello`) but `ready`, only warn: the model's computer may be off;
 * `doctor --json` adds `facts.ai` (the configuration, today's price, the service, the broker's hello, the IPv6 lookup,
 * the workspaces' listeners, the usage files, with `ai.local` its state) — never the key.
 *
 * With `auth: password` (spec §13.3 Password sign-in) there is no GitHub App: its checks and its credentials
 * (`github-client-secret`, `github-app-key`) are skipped, every ACL entry must hold a usable password hash (one without
 * warns — that user cannot sign in; a malformed one fails; a hash is never printed), and a warning says that password
 * sign-in is meant for demos.
 *
 * Everything that touches the host is an injected probe (`DoctorDeps`), so the checks are tested without root,
 * Docker or the network. `doctor --json` prints most facts of spec §13.12 (*(§13.14)* `og: {source, bytes, bytes2x?,
 * fonts?, cfCacheStatus}`).
 */
import { createHash, randomBytes, X509Certificate } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { sniffAsset, SNIFF_HEAD_BYTES } from '../server/assetSniff';
import { publishLoginProblem } from '../shared/cloudNames';
import { featuredMax } from '../shared/featured';
import { cleanAiText, formatUsd, minReserveMicroUsd, priceFor, utcDay, type AiPrice } from '../shared/halugraphAi';
import { GOOGLE_KEY_MAX_BYTES, googleKeyProblem } from './aiKey';
import { AI_USAGE_SCHEMA } from './ai/usage';
import { AI_LOCAL_SOCKET } from './ai/local';
import { AI_CONTROL_MAX_ANSWER_BYTES, AI_CONTROL_SOCKET, AI_SOCKET_DIR, AI_SOCKET_NAME, encodeControlRequest, parseControlAnswer, type HelloAnswer } from './ai/protocol';
import type { SignupFacts, SignupFactsResult } from './auth/access';
import { assistantFindings } from './assistants/doctorChecks';
import type { AiConfig, BlockedHostRow, CloudConfig } from './contracts';
import { appRoot, runningFromSource } from './entry';
import { readDownloads, trustedDownloadKeys, type DownloadsResult } from './gateway/downloads';
import { formatSize } from '../shared/desktop';
import type { Brand } from '../shared/brand';
import { OFFERED_AI_NAMES } from '../shared/offeredAgents';
import { AI_KNOWN_LEVELS, aiDefaultModel, aiModelsOf, aiOffered } from './aiAccess';
import { siteAi } from './brandAgents';
import { PACK_FILES, readBrandPack, type BrandPack } from './brandPack';
import { OG_FILE, OG_FILE_2X } from './gateway/publicFiles';
import { siteBrand } from './siteBrand';
import { NOINDEX, OG_MAX_BYTES, OG_PATH_RE, OG_SIZES, OG_WARN_BYTES, robotsSitemaps, robotsTxt, robotsVerdict } from './gateway/site';
import { siteBlocksTextProblem, siteIndexTextProblem } from './gateway/sites';
import { featuredTextProblem, parseFeatured } from './gateway/featuredFile';
import { createWsdClient } from './wsd/client';
import { passwdUserId } from './wsd/core';
import { createDockerClient, formatIpv4, LABEL_TEST, LABEL_WORKSPACE, parseCidr, type ContainerInspect, type DockerClient, workspaceBridgeName, workspaceContainerSpec, workspaceNetworkSpec, allocateSubnet, demuxDockerStream, discard, workspaceContainerName, workspaceNetworkName } from './wsd/docker';
import { createGithubApp, type GithubApp } from './wsd/githubApp';
import { groupFile, passwdFile } from './wsd/passwd';
import { adminSocketPath, type MaintenanceRow } from './wsd/protocol';
import { execRunner, type CommandResult, type CommandRunner } from './wsd/runner';
import { lookupName, MAX_ADDRESSES_PER_HOST, sanitizeResolved, systemResolve4, type LookupAnswer } from './wsd/blockedHosts';
import { everyHostIpv4, hostsChainProblems, hostsJumpFirst, listedRules } from './wsd/firewall';
import { createShaper, NET_MODULES, shapingTargetOf, UPLINK_DEV, uplinkNetnsOf, type NetnsIdentity, type Shaper, type ShapingTarget } from './wsd/shaping';
import { createVolumeManager, GIB, MAX_SEQ, workspaceUid } from './wsd/volumes';
import { AI_DIR_MODE } from './wsd/core';

export type Status = 'pass' | 'warn' | 'fail' | 'skip';

export interface Finding {
  id: string;
  status: Status;
  title: string;
  detail?: string;
  /** What to do about it (required for warn / fail). */
  fix?: string;
}

export interface DoctorReport {
  findings: Finding[];
  facts: Record<string, unknown>;
  exitCode: 0 | 1 | 2;
}

export interface FileInfo {
  uid: number;
  mode: number;
  size: number;
  isFile: boolean;
  isDir?: boolean;
  isSymlink?: boolean;
  /** *(halugraph AI)* The owning group (absent: not known, never compared). */
  gid?: number;
  /** *(halugraph AI)* A unix socket (lstat). */
  isSocket?: boolean;
}

/** *(spec §13.13)* One ACL entry as doctor needs it (never a password hash). */
export interface AclEntrySummary {
  login: string;
  kind: 'github' | 'password';
  /** A GitHub entry's pinned id (absent: matched by login). */
  id?: number;
  /** The entry's `publish` key as written. */
  publish?: boolean;
  /** *(spec §13.4)* The entry's network cap overrides (`net_down_mbit` / `net_up_mbit`), only when it sets them. */
  netDownMbit?: number;
  netUpMbit?: number;
  /** *(spec §13.3 Sign-up with a CD-Key)* Whether the entry has a password hash, its role, and its `quota_gb` when it sets one. */
  hasPassword?: boolean;
  role?: 'admin' | 'user';
  quotaGb?: number;
}

/** *(spec §13.13 sites-dir)* What a safe read of a gateway-owned file found (its content only when it is a regular file). */
export type GatewayFileRead = { ok: true; text: string } | { ok: false; problem: 'missing' | 'link' | 'not-regular' | 'too-large' | 'unreadable' };

/** *(spec §13.13 aop-publish)* A handshake without a client certificate, and the certificate the server presented. */
export interface TlsPeerAnswer {
  answer: 'answered' | 'forbidden' | 'refused' | 'unreachable';
  /** The presented certificate's SHA-256 fingerprint (`AA:BB:…`), null when the handshake ended before one was seen. */
  fingerprint256: string | null;
}

export interface DoctorDeps {
  loadConfig(file: string): Promise<CloudConfig>;
  /**
   * ACL file check + schema; null error = valid. With `auth: password` also `passwords`: the logins without a hash
   * (they cannot sign in) and those whose hash does not parse (the error names the problem, never the hash).
   * *(spec §13.13)* `entries`: every entry's login, kind, pinned id and `publish` key (publish-config).
   */
  checkAcl(config: CloudConfig): Promise<{ error: string | null; users?: number; passwords?: { missing: string[]; invalid: { login: string; error: string }[] }; entries?: AclEntrySummary[] }>;
  /**
   * *(spec §13.3 Sign-up with a CD-Key)* What a child that dropped root says about the accounts file (`auth/access.ts`
   * `signupFacts`): doctor itself never opens a file of the gateway for these checks. Absent: the checks cannot tell.
   */
  signupFacts?(configPath: string): Promise<SignupFactsResult>;
  /** Throws when the gateway's secrets do not load from `credDir`. */
  loadGatewaySecrets(config: CloudConfig, credDir: string): Promise<void>;
  fileInfo(file: string): Promise<FileInfo | null>;
  readText(file: string): Promise<string | null>;
  /** Free blocks for an unprivileged user, the block size, and *(spec §13.13)* the free inodes. */
  statfs(dir: string): Promise<{ bavail: number; bsize: number; ffree?: number }>;
  docker(): DockerClient | null;
  runner: CommandRunner;
  fetch: typeof fetch;
  githubApp(config: CloudConfig, privateKeyPem: string): GithubApp;
  /**
   * wsd's `firewall_check` on its admin socket: the rules against the snapshot wsd installed, and *(spec §13.4)* each
   * name of `firewall.extra_blocked_hosts` with the addresses wsd drops now.
   */
  firewallCheck(config: CloudConfig): Promise<{ ok: boolean; missing: string[]; blockedHosts?: BlockedHostRow[] }>;
  /**
   * *(spec §13.4)* A name of `firewall.extra_blocked_hosts` looked up as wsd does (the host's resolver and each of
   * `docker.dns`, `lookupName`); absent: doctor does not look the names up itself.
   */
  lookupBlockedHost?(config: CloudConfig, name: string): Promise<LookupAnswer>;
  /** *(round 6)* wsd's `ping` on its admin socket: the volume maintenance under way, `stopping` while wsd waits for it. */
  wsdPing(config: CloudConfig): Promise<{ version: string; maintenance?: MaintenanceRow[]; stopping?: true }>;
  allocatedBytes(config: CloudConfig): Promise<number>;
  /**
   * A TLS handshake to 127.0.0.1:443 for `servername` without a client certificate: does the server answer HTTP?
   * `forbidden`: Apache's own 403 (the Cloudflare-ranges vhost variant refuses an address outside Cloudflare's ranges).
   */
  tlsWithoutClientCert(servername: string): Promise<'answered' | 'forbidden' | 'refused' | 'unreachable'>;
  /** The host's default IPv4 gateway (the LAN router), or null. */
  lanGateway(): Promise<string | null>;
  now(): number;
  /**
   * *(spec §13.14)* At most `maxBytes` of a regular file, opened without following a link (`O_NOFOLLOW`); null for a
   * missing file, a link or anything but a regular file. Default: the real file system.
   */
  readBytes?(file: string, maxBytes: number): Promise<Uint8Array | null>;
  /** *(brands, spec §13.18)* The brand pack `brand:` names, read as the gateway reads it. Default: `readBrandPack`. */
  readBrand?: typeof readBrandPack;
  /** *(spec §13.14)* The release doctor runs from (its `og/` holds the editor screenshot). Default: this build's folder. */
  appRoot?: string;
  /**
   * *(installers, spec §13.14 Downloads)* `<app>/dist/downloads` read as the gateway reads it, checked to be `release`.
   * Default: `readDownloads` with the keys this doctor trusts (`trustedDownloadKeys`: `RELEASE_KEYS` from the bundle).
   */
  readDownloads?(dir: string, release: string): Promise<DownloadsResult>;
  /**
   * *(spec §13.13 sites-dir)* A gateway-owned file (`sites/index.json`, `blocks.json`) opened
   * `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` (a link is never followed, a FIFO never waited on) and read only when `fstat`
   * says it is a regular file of at most `maxBytes`. Default: `readGatewayFileNoFollow`.
   */
  readGatewayFile?(file: string, maxBytes: number): Promise<GatewayFileRead>;
  /** *(spec §13.13)* The names in a folder (not a link to one); null when it is missing or not a folder. */
  listDir?(dir: string): Promise<string[] | null>;
  /** *(spec §13.13)* The bytes of the regular files below `dir` (lstat; links never followed); null past `maxEntries`. */
  treeBytes?(dir: string, maxEntries: number): Promise<number | null>;
  /** *(spec §13.13 aop-publish)* `tlsWithoutClientCert` that also returns the presented certificate's fingerprint. */
  tlsPeer?(servername: string): Promise<TlsPeerAnswer>;
  /**
   * *(spec §13.4)* What the shaper's netns proof reads of a namespace file (its device and inode): a test seam. Default
   * (absent): the real `stat` (shaping.ts `realNetnsIdentity`).
   */
  netnsIdentity?: NetnsIdentity;
  /**
   * *(halugraph AI, spec §13.17)* One request line on a unix socket and the answer line (the broker's control protocol:
   * one request per connection). Default: `aiControlLine`.
   */
  aiControl?(socketPath: string, line: string): Promise<string>;
  /**
   * *(halugraph AI)* The running workspaces' user ids and numbers (wsd's `status` on its admin socket) — never their
   * keys. Default: wsd's admin socket.
   */
  wsdStatus?(config: CloudConfig): Promise<{ user: number; seq: number }[]>;
}

export const CREDENTIALS_DIR = '/etc/halugraph/credentials';
export const TLS_DIR = '/etc/halugraph/tls';
const PROBE_SEQ_BASE = 900_000;
const MIB = 1024 * 1024;
/** *(spec §13.13)* At most this many entries are looked at below one quarantined snapshot (`f/<n>`, ≤ 20 000 files). */
const MAX_SNAPSHOT_ENTRIES = 25_000;

// ---------------------------------------------------------------------------
// Pure rules
// ---------------------------------------------------------------------------

function parseVersion(v: string): number[] | null {
  const m = /^v?(\d+)\.(\d+)(?:\.(\d+))?/.exec(v.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : null;
}

function cmp(a: number[], b: number[]): number {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

/** runc with the November 2025 fixes: ≥ 1.2.8, ≥ 1.3.3, or ≥ 1.4. */
export function runcVersionOk(v: string): boolean {
  const p = parseVersion(v);
  if (!p) return false;
  if (p[0] > 1 || (p[0] === 1 && p[1] >= 4)) return true;
  if (p[0] === 1 && p[1] === 3) return p[2] >= 3;
  if (p[0] === 1 && p[1] === 2) return p[2] >= 8;
  return false;
}

export function versionAtLeast(v: string, min: string): boolean {
  const a = parseVersion(v);
  const b = parseVersion(min);
  return a !== null && b !== null && cmp(a, b) >= 0;
}

/** uids of /etc/passwd and ranges of /etc/subuid that overlap [base, base + count). */
export function uidRangeProblems(base: number, count: number, etcPasswd: string, etcSubuid: string): string[] {
  const end = base + count;
  const out: string[] = [];
  for (const line of etcPasswd.split('\n')) {
    const f = line.split(':');
    const uid = Number(f[2]);
    if (f.length >= 3 && /^\d+$/.test(f[2]) && uid >= base && uid < end) out.push(`/etc/passwd: ${f[0]} has uid ${uid}`);
  }
  for (const line of etcSubuid.split('\n')) {
    const f = line.split(':');
    if (f.length < 3 || !/^\d+$/.test(f[1]) || !/^\d+$/.test(f[2])) continue;
    const s = Number(f[1]);
    const e = s + Number(f[2]);
    if (s < end && base < e) out.push(`/etc/subuid: ${f[0]} has ${s}–${e - 1}`);
  }
  return out;
}

export function parseMeminfo(text: string): { memTotal: number; memAvailable: number } | null {
  const kb = (k: string) => {
    const m = new RegExp(`^${k}:\\s+(\\d+) kB$`, 'm').exec(text);
    return m ? Number(m[1]) * 1024 : null;
  };
  const t = kb('MemTotal');
  const a = kb('MemAvailable');
  return t !== null && a !== null ? { memTotal: t, memAvailable: a } : null;
}

/** The default gateway from /proc/net/route (little-endian hex). */
export function defaultGatewayFromRoute(text: string): string | null {
  for (const line of text.split('\n').slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f.length < 3 || f[1] !== '00000000' || !/^[0-9A-Fa-f]{8}$/.test(f[2]) || f[2] === '00000000') continue;
    const n = Number.parseInt(f[2], 16);
    return [0, 8, 16, 24].map((s) => (n >>> s) & 255).join('.');
  }
  return null;
}

/** Whether updatedb.conf's PRUNEPATHS holds `dir` or a folder above it (so no nightly root walk enters a volume). */
export function prunePathsCover(updatedbConf: string, dir: string): boolean {
  let paths: string[] = [];
  for (const line of updatedbConf.split('\n')) {
    const m = /^\s*PRUNEPATHS\s*=\s*"([^"]*)"\s*$/.exec(line);
    if (m) paths = m[1].split(/\s+/).filter(Boolean); // the last assignment counts, like the shell's
  }
  const want = dir.replace(/\/+$/, '');
  return paths.some((p) => {
    const q = p.replace(/\/+$/, '');
    return q === want || (q !== '' && want.startsWith(`${q}/`)) || q === '';
  });
}

/** ping's maintenance rows as text: `#<seq> <verb> since <since>`, "(waiting for its lock)" when not running yet. */
export function maintenanceSummary(rows: readonly MaintenanceRow[]): string {
  return rows.map((m) => `#${m.seq} ${m.verb} since ${m.since}${m.running ? '' : ' (waiting for its lock)'}`).join('; ');
}

// ---------------------------------------------------------------------------
// halugraph AI (spec §13.17 doctor): pure rules
// ---------------------------------------------------------------------------

export const AI_UNIT = 'halugraph-ai.service';
export const AI_UNIT_FILE = '/etc/systemd/system/halugraph-ai.service';
export const AI_KEY_FILE = `${CREDENTIALS_DIR}/gemini-api-key`;
/** The copy systemd's `LoadCredential=` gives the running unit. */
export const AI_KEY_LOADED = '/run/credentials/halugraph-ai.service/gemini-api-key';
export const AI_STATE_DIR = '/var/lib/halugraph-ai';
export const AI_TMPFILES_FILE = '/etc/tmpfiles.d/halugraph.conf';
/** Only ever looked up (`getent ahostsv6`), never contacted. */
export const AI_GOOGLE_HOST = 'generativelanguage.googleapis.com';
/** The broker's largest key, after trimming (spec §13.17 Secrets and environment; aiKey.ts). */
export const AI_KEY_MAX_BYTES = GOOGLE_KEY_MAX_BYTES;
/** At most this much of a usage file is read. */
const AI_FILE_MAX_BYTES = 16 * MIB;
const GATEWAY_UNIT = 'halugraph-gateway.service';
const AI_LOCAL_RUNBOOK = 'deploy/ornio/README.md "A local model"';
const AI_LOCAL_USER = 'halugraph-local';
const AI_LOCAL_TMPFILES = 'halugraph-local.conf';
const AI_STEP4 = 'deploy/ornio/README.md "halugraph AI", step 4';

/** A mode as doctor prints it: four octal digits (`0751`). */
const mode4 = (i: FileInfo) => (i.mode & 0o7777).toString(8).padStart(4, '0');

/**
 * *(halugraph AI)* The paths of the listening stream sockets in `/proc/net/unix` (`__SO_ACCEPTCON` in its flags, type
 * `0001`); connected, datagram and unnamed sockets are left out. A path is the rest of its line (it may hold a space).
 */
export function unixListeners(text: string): Set<string> {
  const out = new Set<string>();
  for (const line of text.split('\n')) {
    const m = /^\s*[0-9A-Fa-f]+:\s+[0-9A-Fa-f]+\s+[0-9A-Fa-f]+\s+([0-9A-Fa-f]+)\s+([0-9A-Fa-f]+)\s+[0-9A-Fa-f]+\s+\d+ (.+)$/.exec(line);
    if (m && (Number.parseInt(m[1], 16) & 0x10000) !== 0 && Number.parseInt(m[2], 16) === 1) out.add(m[3]);
  }
  return out;
}

/** *(halugraph AI)* `/etc/group`: each group's gid and members (comments, blank and broken lines skipped). */
export function parseEtcGroup(text: string): Map<string, { gid: number; members: string[] }> {
  const out = new Map<string, { gid: number; members: string[] }>();
  for (const line of text.split('\n')) {
    const f = line.split(':');
    if (line.startsWith('#') || f.length < 4 || f[0] === '' || !/^\d+$/.test(f[2])) continue;
    out.set(f[0], { gid: Number(f[2]), members: f[3].split(',').map((m) => m.trim()).filter((m) => m !== '') });
  }
  return out;
}

/**
 * *(halugraph AI)* `/etc/passwd`: each user's uid and primary gid, read as getpwnam and wsd (`passwdUserId`) read it —
 * the first line of a name wins, and a line has exactly seven fields.
 */
export function parseEtcPasswd(text: string): Map<string, { uid: number; gid: number }> {
  const out = new Map<string, { uid: number; gid: number }>();
  const seen = new Set<string>();
  for (const line of text.split('\n')) {
    const f = line.split(':');
    if (line.startsWith('#') || f[0] === '' || seen.has(f[0])) continue;
    seen.add(f[0]);
    if (f.length !== 7 || !/^\d+$/.test(f[2]) || !/^\d+$/.test(f[3])) continue;
    out.set(f[0], { uid: Number(f[2]), gid: Number(f[3]) });
  }
  return out;
}

/** *(halugraph AI)* The supplementary groups of `/proc/<pid>/status` (`Groups:`), null without that line. */
export function procGroups(status: string): number[] | null {
  const m = /^Groups:[ \t]*(.*)$/m.exec(status);
  return m ? m[1].split(/\s+/).filter((g) => /^\d+$/.test(g)).map(Number) : null;
}

/**
 * *(halugraph AI)* The IPv6 addresses of a `getent ahostsv6` answer, each once — never an IPv4-mapped `::ffff:` one
 * (glibc asks with AI_V4MAPPED, so a name without AAAA records answers with those: no route to Google over IPv6).
 */
export function ahostsV6Addresses(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split('\n')) {
    const a = line.trim().split(/\s+/)[0] ?? '';
    if (net.isIPv6(a) && !/^::ffff:/i.test(a) && !out.includes(a)) out.push(a);
  }
  return out;
}

/**
 * *(halugraph AI)* Why the `gemini-api-key` credential is malformed for the broker, or null: the broker's
 * own rule (aiKey.ts `googleKeyProblem`) — trimmed, it is empty, holds a control character or a character above U+00FF
 * (no HTTP header carries it), or has more than 512 bytes.
 * Never quotes it.
 */
export function geminiKeyProblem(bytes: Uint8Array): string | null {
  return googleKeyProblem(new TextDecoder().decode(bytes));
}

/** pico-USD per token as USD per 1M tokens, at least two decimals (`0.75`, `0.075`, `1.50`). */
function usdPer1M(pico: number): string {
  return (pico / 1e6).toFixed(6).replace(/(\.\d\d\d*?)0+$/, '$1');
}

const DAY_MS = 86_400_000;
const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);

/** The first day on which Google charges for cache writes on all Gemini 4 models, Gemini Helium included (its pricing page, read 2026-12-30). */
const CACHE_WRITE_FROM = '2027-01-12';
const chargesCacheWrites = (model: string) => model === 'gemini-helium' || model.startsWith('gemini-4-');

/**
 * *(halugraph AI)* The `ai-config` finding (pure): skip while `daily_usd_per_user` is 0 (off for everyone); fail when no
 * configured model has a price today (the broker is off); else each model with its thinking and today's price, access, the budgets
 * and `upstream_ip`. Warns: some models have no price today (not offered); a per-user budget above the total (the total caps the
 * day) or below a model's smallest reservation (it can never start); an offered model's newest price period started more than 365
 * days ago; a thinking level Google does not document for the model (`AI_KNOWN_LEVELS`); a Gemini 4 price that is
 * without `cache_write`, or has less than 1.25 times `input`, on 2027-01-12 or later (said before that day too); gVisor (`runsc`).
 */
export function aiConfigFinding(ai: AiConfig, o: { now: number; runtime: string }): { status: Status; detail: string; fix?: string } {
  if (ai.dailyBudgetMicroUsd === 0) return { status: 'skip', detail: 'halugraph AI is off for everyone (daily_usd_per_user: 0)' };
  const day = utcDay(o.now);
  const models = aiModelsOf(ai);
  const offered = aiOffered(ai, day);
  const priceText = (p: AiPrice) =>
    `today's price (from ${p.from}): $${usdPer1M(p.inputPico)} input, $${usdPer1M(p.outputPico)} output, $${usdPer1M(p.cachedInputPico)} cached input${p.cacheWritePico === undefined ? '' : `, $${usdPer1M(p.cacheWritePico)} cache write`} per 1M tokens`;
  const money = `${formatUsd(ai.dailyBudgetMicroUsd)} per user and ${formatUsd(ai.totalBudgetMicroUsd)} in all per UTC day`;
  const summary = [
    ...(models.length === 1
      ? [`${ai.model}, thinking ${ai.thinking}, access ${ai.access}`, money, ...offered.map((m) => priceText(m.price))]
      : [...offered.map(({ config, price }) => `${config.model}, thinking ${config.thinking}, ${priceText(price)}`), `access ${ai.access}`, money]),
    `upstream_ip ${ai.upstreamIp}`,
  ].join('; ');
  const RESTART = 'then sudo systemctl restart halugraph-ai';
  const fails: { detail: string; fix: string }[] = [];
  const warns: { detail: string; fix: string }[] = [];
  const names = models.map((m) => m.model).join(', ');
  const priceFix = (model: string) => `add a prices entry (the owner confirms Google's prices) for ${model} to ai.prices in cloud.yaml, ${RESTART}`;
  if (offered.length === 0) fails.push({ detail: `no price for ${models.length > 1 ? 'any of ' : ''}${names} on ${day}: halugraph AI is off`, fix: priceFix(names) });
  else {
    for (const { model } of models) if (!offered.some((m) => m.config.model === model)) warns.push({ detail: `${model} has no price on ${day}: it is not offered`, fix: priceFix(model) });
  }
  if (ai.dailyBudgetMicroUsd > ai.totalBudgetMicroUsd) {
    warns.push({
      detail: `daily_usd_per_user (${formatUsd(ai.dailyBudgetMicroUsd)}) is above daily_usd_total (${formatUsd(ai.totalBudgetMicroUsd)}): the total caps everyone's day together`,
      fix: `lower ai.daily_usd_per_user to daily_usd_total or below (or raise daily_usd_total), ${RESTART}`,
    });
  }
  for (const { config, price } of offered) {
    const { model, thinking } = config;
    const newest = ai.prices.filter((p) => p.model === model).reduce((n, p) => (p.from > n ? p.from : n), price.from);
    const age = daysBetween(newest, day);
    if (age > 365) {
      warns.push({
        detail: `the newest ${model} price is from ${newest}, ${age} days ago: Google may have changed its prices`,
        fix: `check Google's Gemini API pricing page (the paid Standard tier) and add a prices entry with its model and from (the owner confirms the prices), ${RESTART}`,
      });
    }
    const smallest = minReserveMicroUsd(price, ai.maxOutputTokens);
    if (smallest > ai.dailyBudgetMicroUsd) {
      warns.push({
        detail: `daily_usd_per_user (${formatUsd(ai.dailyBudgetMicroUsd)}) is below the smallest request of ${model} (${formatUsd(smallest)}): it can never start`,
        fix: `raise ai.daily_usd_per_user, lower ai.max_output_tokens or take the model out of cloud.yaml, ${RESTART}`,
      });
    }
    const levels = AI_KNOWN_LEVELS[model];
    if (levels && !levels.includes(thinking)) {
      warns.push({
        detail: `${model} has no thinking level ${thinking} (${levels.join(', ')}; Google's documentation, read 2026-12-30): Google may refuse every request`,
        fix: `set a level the model has in cloud.yaml, ${RESTART}`,
      });
    }
  }
  // before that day, the price that will apply on it: the entry is easily forgotten
  const later = day < CACHE_WRITE_FROM;
  const unmetered = models.flatMap(({ model }) => {
    const p = chargesCacheWrites(model) ? priceFor(ai.prices, model, later ? CACHE_WRITE_FROM : day) : null;
    return p && (p.cacheWritePico === undefined || p.cacheWritePico < Math.floor(p.inputPico * 1.25)) ? [model] : [];
  });
  if (unmetered.length > 0) {
    const whose = unmetered.join(' and ');
    warns.push({
      detail: `Google charges 1.25 times the input price for cache writes on all Gemini 4 models, Gemini Helium included, from ${CACHE_WRITE_FROM}: the meter ${later ? 'will count' : 'counts'} too little for ${whose}`,
      fix: `${later ? `add a prices entry from ${CACHE_WRITE_FROM} for` : "correct today's prices entry of"} ${whose}: Google's input price as input and 1.25 times that as cache_write, ${RESTART}`,
    });
  }
  if (o.runtime === 'runsc') warns.push({ detail: 'docker.runtime: runsc', fix: "halugraph AI needs runc, or runsc with --host-uds=open (gVisor refuses the workspace's connections to the broker's socket otherwise)" });
  const fix = [...new Set([...fails, ...warns].map((w) => w.fix))].join('; ');
  if (fails.length > 0) return { status: 'fail', detail: [...fails, ...warns].map((w) => w.detail).concat(summary).join('; '), fix };
  if (warns.length > 0) return { status: 'warn', detail: [summary, ...warns.map((w) => w.detail)].join('; '), fix };
  return { status: 'pass', detail: summary };
}

/** *(spec §13.13)* `index.json` / `blocks.json` larger than this are not read (doctor reads them as root). */
export const SITES_FILE_MAX_BYTES = 64 * 1024 * 1024;
const SITE_VERSION_RE = /^[0-9a-f]{24}$/;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** *(spec §13.13)* What `sites/index.json` holds, or why it is not a site index (a problem never quotes the file). */
export type SitesIndexSummary = { ok: true; users: number; sites: number; bytes: number; quarantined: string[] } | { ok: false; problem: string };

/**
 * *(spec §13.13 sites-dir)* The site index as doctor checks it: `{schema: 1, users: {<id>: {sites: {<project>: {bytes,
 * …}}}}, retired?: [], quarantined?: [{version, …}]}` — the users with a site, the sites and their bytes, and the
 * quarantined versions (only 24 lower-case hex: never a path taken from the file). The gateway's store
 * (src/cloud/gateway/sites.ts) is the authority on the rest; this check only finds a file it could not use.
 */
export function sitesIndexSummary(text: string): SitesIndexSummary {
  const no = (problem: string): SitesIndexSummary => ({ ok: false, problem });
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    // (JSON.parse's message quotes the text)
    return no('not JSON');
  }
  if (!isRecord(j)) return no('not an object');
  if (j.schema !== 1) return no('schema is not 1');
  if (!isRecord(j.users)) return no('"users" is not an object');
  let users = 0;
  let sites = 0;
  let bytes = 0;
  for (const u of Object.values(j.users)) {
    if (!isRecord(u)) return no('a user entry is not an object');
    if (u.sites === undefined) continue;
    if (!isRecord(u.sites)) return no('the sites of a user are not an object');
    const list = Object.values(u.sites);
    for (const site of list) {
      if (!isRecord(site) || typeof site.bytes !== 'number' || !Number.isFinite(site.bytes) || site.bytes < 0) return no('a site has no byte count');
      bytes += site.bytes;
    }
    sites += list.length;
    if (list.length > 0) users++;
  }
  if (j.retired !== undefined && !Array.isArray(j.retired)) return no('"retired" is not a list');
  if (j.quarantined !== undefined && (!Array.isArray(j.quarantined) || !j.quarantined.every(isRecord))) return no('"quarantined" is not a list of snapshots');
  // and the gateway's own check: what its site store calls damaged (nothing served), the doctor fails too
  const strict = siteIndexTextProblem(text);
  if (strict !== null) return no(strict);
  const quarantined = ((j.quarantined ?? []) as Record<string, unknown>[]).map((q) => q.version).filter((v): v is string => typeof v === 'string' && SITE_VERSION_RE.test(v));
  return { ok: true, users, sites, bytes, quarantined };
}

/** *(spec §13.13 sites-dir)* Why `sites/blocks.json` is not a blocks file (`{schema: 1, users: {<id>: {by, at, reason}}}`), or null. */
export function sitesBlocksProblem(text: string): string | null {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return 'not JSON';
  }
  if (!isRecord(j)) return 'not an object';
  if (j.schema !== 1) return 'schema is not 1';
  if (!isRecord(j.users)) return '"users" is not an object';
  if (!Object.values(j.users).every(isRecord)) return 'a block is not an object';
  return siteBlocksTextProblem(text);
}

/** The crawlers whose robots.txt answers `e2e-public` checks: `*` and the link-preview bots (spec §13.14 doctor). */
export const ROBOTS_AGENTS = ['*', 'Googlebot', 'Twitterbot', 'LinkedInBot', 'Slackbot-LinkExpanding', 'facebookexternalhit', 'Discordbot'] as const;

/** The `<meta>` / `<link>` / `<script>` start tags of an HTML text with their attributes (names lower case, values unescaped). */
export function htmlTags(html: string, names: readonly string[]): { name: string; attrs: Record<string, string> }[] {
  const out: { name: string; attrs: Record<string, string> }[] = [];
  const unescape = (v: string) => v.replace(/&(amp|quot|lt|gt|#39|#x27|apos);/g, (_, e: string) => ({ amp: '&', quot: '"', lt: '<', gt: '>', '#39': "'", '#x27': "'", apos: "'" })[e]!);
  for (const m of html.matchAll(/<([a-zA-Z][a-zA-Z0-9-]*)\b([^>]*)>/g)) {
    const name = m[1].toLowerCase();
    if (!names.includes(name)) continue;
    const attrs: Record<string, string> = {};
    for (const a of m[2].matchAll(/([^\s"'=<>\/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) attrs[a[1].toLowerCase()] = unescape(a[2] ?? a[3] ?? a[4] ?? '');
    out.push({ name, attrs });
  }
  return out;
}

/** The `type`s under which a browser runs an inline `<script>` (HTML's JavaScript MIME type essence matches, and `module`). */
const SCRIPT_TYPES = new Set(['', 'module', 'text/javascript', 'application/javascript', 'application/ecmascript', 'application/x-ecmascript', 'application/x-javascript', 'text/ecmascript', 'text/javascript1.0', 'text/javascript1.1', 'text/javascript1.2', 'text/javascript1.3', 'text/javascript1.4', 'text/javascript1.5', 'text/jscript', 'text/livescript', 'text/x-ecmascript', 'text/x-javascript']);

/**
 * *(featured, spec §13.16)* The inline `<script>` blocks of a page (none with `src`), by one forward scan: the
 * executable ones — no `type`, a JavaScript type or `module` — and the data blocks (`application/ld+json` …), whose
 * hash must never be an allowed script source. A block without its end tag ends the scan.
 */
export function inlineScripts(html: string): { executable: string[]; data: string[] } {
  const lower = html.toLowerCase();
  const executable: string[] = [];
  const data: string[] = [];
  let i = 0;
  for (;;) {
    const open = lower.indexOf('<script', i);
    if (open < 0) break;
    const next = lower[open + 7] ?? '';
    if (next !== '>' && next !== '/' && !/\s/.test(next)) {
      i = open + 7; // <scripts>, <script-x>: another tag
      continue;
    }
    const end = lower.indexOf('>', open);
    const close = end < 0 ? -1 : lower.indexOf('</script', end + 1);
    if (close < 0) break;
    const attrs: Record<string, string> = {};
    for (const a of html.slice(open + 7, end).matchAll(/([^\s"'=<>\/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) attrs[a[1].toLowerCase()] = a[2] ?? a[3] ?? a[4] ?? '';
    i = close + 8;
    if ('src' in attrs) continue;
    const body = html.slice(end + 1, close);
    (SCRIPT_TYPES.has((attrs.type ?? '').trim().toLowerCase()) ? executable : data).push(body);
  }
  return { executable, data };
}

/** A CSP directive's sources (empty when the policy lacks it), names compared without case. */
export function cspDirective(csp: string, name: string): string[] {
  for (const d of csp.split(';')) {
    const parts = d.trim().split(/\s+/);
    if (parts[0]?.toLowerCase() === name) return parts.slice(1);
  }
  return [];
}

/** `'sha256-<base64>'`: an inline script's CSP hash source (the UTF-8 bytes of its text). */
export const cspHashOf = (text: string) => `'sha256-${createHash('sha256').update(text, 'utf8').digest('base64')}'`;

export function exitCodeOf(findings: readonly Finding[]): 0 | 1 | 2 {
  if (findings.some((f) => f.status === 'fail')) return 1;
  if (findings.some((f) => f.status === 'warn')) return 2;
  return 0;
}

/** The script a probe container runs (Node 22 in the workspace image); one JSON line `{probe: [{id, ok, detail}]}`. */
export const PROBE_SCRIPT = String.raw`
const net=require('net'),dns=require('dns').promises,fs=require('fs'),cp=require('child_process'),https=require('https');
const [target,gw,...host]=process.argv.slice(1);
const tcp=(h,p)=>new Promise(r=>{const s=net.connect({host:h,port:p,timeout:3000});s.on('connect',()=>{s.destroy();r(true)});s.on('timeout',()=>{s.destroy();r(false)});s.on('error',()=>r(false))});
(async()=>{const out=[];const add=(id,ok,detail)=>out.push({id,ok:!!ok,detail:detail===undefined?undefined:String(detail)});
for(const h of host)for(const p of [22,80,443])add('no route to the host '+h+':'+p,!(await tcp(h,p)));
if(gw&&gw!=='-')add('no route to the LAN gateway '+gw,!(await tcp(gw,80))&&!(await tcp(gw,443)));
if(target&&target!=='-')add('no route to another workspace',!(await tcp(target,7070)));
add('port 25 on the internet is blocked',!(await tcp('smtp.gmail.com',25)));
let d=false;try{await dns.resolve4('api.github.com');d=true}catch{}add('DNS resolves',d);
const gh=await new Promise(r=>{const q=https.get('https://api.github.com/',{headers:{'user-agent':'halugraph-doctor'},timeout:8000},s=>{s.resume();r(s.statusCode>0)});q.on('error',()=>r(false));q.on('timeout',()=>{q.destroy();r(false)})});add('api.github.com is reachable',gh);
let nv=[];try{nv=fs.readdirSync('/dev').filter(n=>n.startsWith('nv'))}catch{}add('no /dev/nv* devices',nv.length===0,nv.join(' '));
const st=fs.readFileSync('/proc/self/status','utf8');const f=k=>(new RegExp('^'+k+':\\s*(\\S+)','m').exec(st)||[])[1];
add('CapEff is 0',/^0+$/.test(f('CapEff')||'x'),f('CapEff'));add('NoNewPrivs is 1',f('NoNewPrivs')==='1',f('NoNewPrivs'));add('Seccomp is 2 (filter)',f('Seccomp')==='2',f('Seccomp'));
add('runs as its own uid',String(process.getuid())===process.env.HLG_EXPECT_UID,process.getuid());
let ro=false;try{fs.writeFileSync('/usr/.hlg-probe','x')}catch(e){ro=e.code==='EROFS'||e.code==='EACCES'}add('/usr is read-only',ro);
const fails=c=>{try{cp.execFileSync(c[0],c.slice(1),{stdio:'ignore',timeout:5000});return false}catch{return true}};
let ex='';try{fs.writeFileSync('/tmp/.hlg-exec','#!/bin/sh\necho ran\n',{mode:0o700});ex=cp.execFileSync('/tmp/.hlg-exec',{timeout:5000}).toString().trim()}catch(e){ex=e.code||'failed'}add('programs run from /tmp',ex==='ran',ex);
add('mount fails',fails(['mount','-t','tmpfs','none','/tmp']));add('unshare -U fails',fails(['unshare','-U','true']));
process.stdout.write(JSON.stringify({probe:out})+'\n')})();
`;

/** The target probe: listens on 7070 so "no route to another workspace" means the firewall, not a closed port. */
export const PROBE_TARGET_SCRIPT = `require('net').createServer(s=>s.end('hello\\n')).listen(7070,'0.0.0.0');setTimeout(()=>process.exit(0),120000);`;

/** Findings from a probe container's output (anything malformed is a failure). */
export function parseProbeOutput(text: string): Finding[] {
  const line = text.split('\n').find((l) => l.startsWith('{"probe":'));
  if (!line) return [{ id: 'probe', status: 'fail', title: 'probe workspace', detail: 'the probe printed no result', fix: 'run the probe image by hand: docker logs of hlg-ws-9xxxxx; is the workspace image built?' }];
  let parsed: { probe?: { id?: unknown; ok?: unknown; detail?: unknown }[] };
  try {
    parsed = JSON.parse(line) as typeof parsed;
  } catch {
    return [{ id: 'probe', status: 'fail', title: 'probe workspace', detail: 'the probe result is not JSON', fix: 'rebuild the workspace image (deploy/workspace/Dockerfile)' }];
  }
  return (parsed.probe ?? []).map((c) => ({
    id: `probe:${String(c.id)}`,
    status: c.ok === true ? 'pass' : 'fail',
    title: `probe workspace: ${String(c.id)}`,
    ...(c.detail !== undefined && c.detail !== null ? { detail: String(c.detail) } : {}),
    ...(c.ok === true ? {} : { fix: 'a workspace is not isolated as spec §13.4 requires: check the firewall chains, the container options and the AppArmor / seccomp setup before letting anyone in' }),
  }));
}

// ---------------------------------------------------------------------------
// The checks
// ---------------------------------------------------------------------------

/** *(spec §13.13)* `data_dir/sites` as doctor found it (read once for publish-config and sites-dir). */
interface SitesInspection {
  /** lstat of the folder (null: missing). */
  dir: FileInfo | null;
  index: GatewayFileRead;
  blocks: GatewayFileRead;
  /** *(featured)* `featured.json` (missing: no pins). */
  featured: GatewayFileRead;
  /** *(featured)* Its pins: 0 without the file, null while it is damaged or was not read. */
  featuredPins: number | null;
  /** index.json's summary — an empty index when it is missing and v/ holds nothing; null when it was not read. */
  summary: SitesIndexSummary | null;
  /** The names in v/ (null: none or not a folder). */
  snapshots: string[] | null;
  /** The bytes of the quarantined snapshots (null: unknown). */
  quarantinedBytes: number | null;
}

const EMPTY_SITES: SitesIndexSummary = { ok: true, users: 0, sites: 0, bytes: 0, quarantined: [] };

async function inspectSitesDir(deps: DoctorDeps, dir: string): Promise<SitesInspection> {
  const read = deps.readGatewayFile ?? readGatewayFileNoFollow;
  const list = deps.listDir ?? listDirNoFollow;
  const tree = deps.treeBytes ?? treeBytesNoFollow;
  const missing: GatewayFileRead = { ok: false, problem: 'missing' };
  const info = await deps.fileInfo(dir);
  // only a real folder is looked into (a link to one is never followed)
  if (info === null || info.isSymlink || info.isFile || info.isDir === false) {
    return { dir: info, index: missing, blocks: missing, featured: missing, featuredPins: info === null ? 0 : null, summary: info === null ? EMPTY_SITES : null, snapshots: null, quarantinedBytes: info === null ? 0 : null };
  }
  const index = await read(path.join(dir, 'index.json'), SITES_FILE_MAX_BYTES);
  const blocks = await read(path.join(dir, 'blocks.json'), SITES_FILE_MAX_BYTES);
  // (featured, spec §13.16) the pins: the store's own rule decides; a problem never quotes the file
  const featured = await read(path.join(dir, 'featured.json'), SITES_FILE_MAX_BYTES);
  const featuredPins = featured.ok ? (featuredTextProblem(featured.text) === null ? parseFeatured(featured.text).length : null) : featured.problem === 'missing' ? 0 : null;
  const snapshots = await list(path.join(dir, 'v'));
  // a missing index with snapshots present is damaged storage, not an empty index (spec §13.13)
  const summary = index.ok ? sitesIndexSummary(index.text) : index.problem === 'missing' && (snapshots?.length ?? 0) === 0 ? EMPTY_SITES : null;
  let quarantinedBytes: number | null = summary?.ok ? 0 : null;
  if (summary?.ok) {
    for (const version of summary.quarantined) {
      const bytes = await tree(path.join(dir, 'v', version, 'f'), MAX_SNAPSHOT_ENTRIES);
      if (bytes === null) {
        quarantinedBytes = null;
        break;
      }
      quarantinedBytes = (quarantinedBytes ?? 0) + bytes;
    }
  }
  return { dir: info, index, blocks, featured, featuredPins, summary, snapshots, quarantinedBytes };
}

export interface DoctorOptions {
  configPath: string;
  slow?: boolean;
  probe?: boolean;
}

/** An age as doctor prints it: `42 s`, `3 min`, `5 h`, `2 days`. */
export function ageText(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s} s`;
  if (s < 90 * 60) return `${Math.round(s / 60)} min`;
  if (s < 48 * 3600) return `${Math.round(s / 3600)} h`;
  return `${Math.round(s / 86400)} days`;
}

/**
 * *(spec §13.4)* The `blocked-hosts` finding (pure): each configured name with the addresses wsd drops and their age.
 * Fails when wsd does not report a name, when an address is not dropped, when `HLG-HOSTS` is out of order or holds a
 * rule that is not wsd's (`hostsChainProblems` of its `iptables -S` listing — the RETURN last, an ACCEPT nowhere), or when
 * `HLG-FWD` does not jump to it first (above the ESTABLISHED return: a jump below it lets established connections
 * through); warns on a failed lookup (the addresses are held), a stale one (24 h without an answer), no record (blocks
 * nothing once the last addresses are 24 h old), none yet, a name that blocks nothing, more than 8 addresses, a resolver
 * that failed while another answered, and an address doctor's own lookup gives that `HLG-HOSTS` does not drop (wsd
 * looks the names up every 60 s: run doctor again in a minute). `hostsRules` / `fwdRules`: the chains' `-A` lines, null
 * when they could not be listed.
 */
export function blockedHostsFinding(p: {
  names: readonly string[];
  rows: readonly BlockedHostRow[] | undefined;
  hostsRules: readonly string[] | null;
  fwdRules: readonly string[] | null;
  /** Doctor's own lookup per name: the addresses wsd would block (sanitized, at most 8), when it answered. */
  ownLookup?: ReadonlyMap<string, readonly string[]>;
  now: number;
}): { status: 'pass' | 'warn' | 'fail'; detail: string; fix?: string } {
  const { names, rows, hostsRules, fwdRules, now } = p;
  const lines: string[] = [];
  const failures: string[] = [];
  const warnings: string[] = [];
  const age = (iso: string | null) => (iso === null ? 'never' : `${ageText(now - Date.parse(iso))} ago`);
  const dropped = new Set((hostsRules ?? []).flatMap((l) => /^-A HLG-HOSTS -d ([0-9.]+)\/32 -j DROP$/.exec(l)?.[1] ?? []));
  for (const name of names) {
    const row = rows?.find((r) => r.name === name);
    if (!row) {
      failures.push(`${name}: wsd does not block it (not in its list)`);
      continue;
    }
    const held = row.addresses.join(', ') || 'nothing';
    const ignored = row.ignored?.length ? `; ignores ${row.ignored.join(', ')}` : '';
    const capped = row.capped?.length ? `; not blocked (over 8): ${row.capped.join(', ')}` : '';
    if (row.status === 'ok') {
      lines.push(`${name} → ${held} (resolved ${age(row.resolvedAt)})${ignored}${capped}`);
      if (row.error) warnings.push(`${name}: ${row.error} (another resolver answered)`);
    } else if (row.status === 'failed') {
      lines.push(`${name} → ${held} (the lookup failed: ${row.error ?? '?'}; last answer ${age(row.resolvedAt)})`);
      if (row.addresses.length === 0) warnings.push(`${name}: the lookup failed and nothing is blocked yet`);
      else warnings.push(row.stale ? `${name}: no answer for 24 h or more — still blocked` : `${name}: the lookup failed — the last addresses stay blocked`);
    } else if (row.status === 'none') {
      const why = /^E[A-Z]+$/.test(row.error ?? '') || row.error === undefined ? 'no address record' : row.error;
      lines.push(`${name} → ${held} (${why === 'no address record' ? `no address record: ${row.error ?? '?'}` : why}; last answer ${age(row.resolvedAt)})${ignored}`);
      warnings.push(row.addresses.length > 0 ? `${name}: ${why} — held until 24 h after the last answer, then it blocks nothing` : `${name}: ${why} — it blocks nothing`);
    } else {
      lines.push(`${name} → ${held} (not looked up yet)`);
      warnings.push(`${name}: not looked up yet`);
    }
    if (row.capped?.length) warnings.push(`${name}: more than 8 addresses — ${row.capped.join(', ')} not blocked`);
    if (hostsRules !== null) for (const a of row.addresses) if (!dropped.has(a)) failures.push(`${a} of ${name} is not dropped in HLG-FWD (no -d ${a}/32 -j DROP in HLG-HOSTS)`);
    for (const a of p.ownLookup?.get(name) ?? []) {
      if (!dropped.has(a)) warnings.unshift(`${name}: doctor's own lookup gives ${a}, which HLG-HOSTS does not drop (wsd looks the names up every 60 s: run doctor again in a minute)`);
    }
  }
  if (rows !== undefined && rows.length > 0) {
    if (hostsRules === null) failures.push('HLG-HOSTS does not exist (iptables -S HLG-HOSTS)');
    else {
      const all = rows.filter((r) => names.includes(r.name)).flatMap((r) => r.addresses);
      // the missing drops are named per name above; the rest: stale or doubled drops, foreign rules, the RETURN's place
      failures.push(...hostsChainProblems(hostsRules, all).filter((x) => !x.startsWith('iptables -A ')));
    }
    if (fwdRules === null || !hostsJumpFirst(fwdRules)) failures.push('HLG-FWD does not jump to HLG-HOSTS first (above its ESTABLISHED return)');
  }
  const detail = [...failures, ...warnings, ...lines].join('; ');
  if (failures.length > 0) {
    return {
      status: 'fail',
      detail,
      fix: 'wsd drops each address within 60 s of a lookup and puts HLG-HOSTS back in order (its firewall round, journalctl -u halugraph-wsd); after a change of firewall.extra_blocked_hosts in cloud.yaml restart halugraph-wsd; iptables -S HLG-FWD and iptables -S HLG-HOSTS show what is there',
    };
  }
  if (warnings.length > 0) {
    return {
      status: 'warn',
      detail,
      fix: "check the name's DNS (resolvectl query <name> on the host, dig @1.1.1.1 <name>): a failed lookup keeps the last addresses blocked (never unblocked), a name without an address that may be blocked blocks nothing — fix the record or remove the name from firewall.extra_blocked_hosts",
    };
  }
  return { status: 'pass', detail };
}

// ------------------------------------------------------------------------------------------------ sign-up with a CD-Key

const SIGNUP_CHECKS = [
  ['signup-config', 'sign-up settings'],
  ['signup-store', 'accounts made with a CD-Key'],
  ['signup-capacity', 'room for the unused CD-Keys'],
] as const;
type SignupCheckId = (typeof SIGNUP_CHECKS)[number][0];

/** Below this a new workspace cannot hold the largest template while a project is made from it (spec §13.8). */
const SIGNUP_QUOTA_WARN_GB = 3;
const SIGNUP_REPAIR =
  'stop halugraph-gateway.service, keep the file as signup.json.bad, copy signup.json.prev over it (cp -p), run doctor again, start the gateway: the last change is lost, see "Repair signup.json" in deploy/ornio/README.md';

/** lstat of the accounts file; its folder first, so a link in its place is reported and not walked through. */
async function signupFileInfo(deps: DoctorDeps, dir: string, file: string): Promise<FileInfo | null> {
  const folder = await deps.fileInfo(dir);
  if (!folder || folder.isSymlink) return folder;
  return deps.fileInfo(file);
}

/** The entries with those of the accounts made with a CD-Key, as far as publishing goes (`acl.ts` `mergeAccounts`). */
function withSignedUp(entries: readonly AclEntrySummary[], accounts: SignupFacts['accounts'], signup: CloudConfig['signup']): AclEntrySummary[] {
  if (!signup) return [...entries];
  const byLogin = new Map(accounts.map((a) => [a.login, a]));
  const out: AclEntrySummary[] = [];
  for (const e of entries) {
    const a = byLogin.get(e.login.toLowerCase());
    byLogin.delete(e.login.toLowerCase());
    if (!a || e.hasPassword !== false) out.push(e);
    else if (a.state === 'active' && e.role !== 'admin') out.push({ ...e, publish: e.publish ?? signup.publish });
  }
  for (const a of byLogin.values()) if (a.state === 'active') out.push({ login: a.login, kind: 'password', ...(signup.publish === undefined ? {} : { publish: signup.publish }) });
  return out;
}

/** `facts.signup` of `doctor --json`: counts, never a login or a key. */
export function signupFactsSummary(f: SignupFacts) {
  const sum = (k: 'unused' | 'used' | 'revoked' | 'expired') => f.batches.reduce((n, b) => n + b[k], 0);
  return {
    open: f.open,
    batches: f.batches.length,
    keys: { unused: sum('unused'), used: sum('used'), revoked: sum('revoked'), expired: sum('expired') },
    accounts: f.accounts.length,
    blocked: f.accounts.filter((a) => a.state === 'blocked').length,
    deleted: f.deleted.length,
  };
}

export interface SignupCheckInput {
  config: Pick<CloudConfig, 'signup' | 'limits' | 'store' | 'ai' | 'publish'>;
  facts: SignupFactsResult;
  /** lstat of `path` (null: it does not exist yet). */
  file: FileInfo | null;
  path: string;
  /** Who owns the data folder. */
  dataUid: number | null;
  aclEntries: readonly AclEntrySummary[] | null;
  /** The store's free disk; null: unknown. */
  freeBytes: number | null;
}

/** *(spec §13.3 Sign-up with a CD-Key, §13.12)* `signup-config`, `signup-store` and `signup-capacity` (pure; `signup:` is set). */
export function signupFindings(i: SignupCheckInput): Record<SignupCheckId, { status: Finding['status']; detail: string; fix?: string }> {
  const signup = i.config.signup!;
  const gb = (bytes: number) => `${Math.round(bytes / GIB)} GB`;
  const facts = i.facts.ok && i.facts.facts.problem === undefined ? i.facts.facts : null;
  const quota = signup.limits.quotaGb ?? i.config.limits.quotaGb;

  const conf: { detail: string; fix: string }[] = [];
  if (quota < SIGNUP_QUOTA_WARN_GB) conf.push({ detail: `signup.quota_gb ${quota}: the largest template cannot be made in it`, fix: `set signup.quota_gb to ${SIGNUP_QUOTA_WARN_GB} or more` });
  if (i.config.ai?.access === 'everyone' && signup.aiDailyUsd === undefined) conf.push({ detail: "no signup.ai_daily_usd: every new account gets ai.daily_usd_per_user of the budget all users share", fix: 'set signup.ai_daily_usd (0: no halugraph AI for them)' });
  const reserved = (facts?.accounts ?? []).filter((a) => signup.reservedLogins.includes(a.login)).map((a) => a.login);
  if (reserved.length > 0) conf.push({ detail: `signup.reserved_logins names an account that exists: ${reserved.join(', ')}`, fix: 'the account keeps its login; halugraph-cloud users delete removes it' });

  const bad: string[] = [];
  const f = i.file;
  if (f) {
    if (f.isSymlink) bad.push(`${i.path} (or its folder) is a symbolic link`);
    else if (!f.isFile) bad.push(`${i.path} is not a regular file`);
    else {
      if (i.dataUid !== null && f.uid !== i.dataUid) bad.push(`${i.path} is owned by uid ${f.uid}, data_dir by uid ${i.dataUid}`);
      if ((f.mode & 0o077) !== 0) bad.push(`${i.path}: mode ${(f.mode & 0o777).toString(8).padStart(4, '0')} (others can read it)`);
    }
  }
  const ownerOnly = bad.length > 0 && f?.isFile === true && !f.isSymlink && facts !== null;
  if (!i.facts.ok) bad.push(i.facts.error);
  else if (i.facts.facts.problem !== undefined) bad.push(i.facts.facts.problem);

  const warns: { detail: string; fix: string }[] = [];
  const accounts = new Set(facts?.accounts.map((a) => a.login));
  for (const e of i.aclEntries ?? []) {
    const login = e.login.toLowerCase();
    if (e.kind !== 'password' || !accounts.has(login)) continue;
    if (e.hasPassword === false) {
      if (e.role === 'admin') warns.push({ detail: `the ACL lists ${login} as an admin without a password, and ${login} signed up with a CD-Key: nobody can sign in as ${login}`, fix: `remove the ACL entry of ${login}, or give it a password with halugraph-cloud acl passwd once the account is deleted` });
      continue;
    }
    if (e.hasPassword !== true) continue;
    const grows = e.quotaGb === undefined && i.config.limits.quotaGb > quota ? `; ${login}'s volume grows to ${i.config.limits.quotaGb} GB at the next start` : '';
    warns.push({ detail: `${login} has a password in the ACL and an account made with a CD-Key: only the ACL's counts${grows}`, fix: `remove the entry of ${login} from the ACL${grows === '' ? '' : `, or add quota_gb: ${quota} to it`}` });
  }

  const cap: { detail: string; fix: string }[] = [];
  if (facts) {
    const { allocatedBytes: have, budgetBytes: budget, unusedKeys } = facts.capacity;
    const more = unusedKeys * quota * GIB;
    if (have + more > budget)
      cap.push({ detail: `${gb(have)} given out + ${unusedKeys} unused keys × ${quota} GB is more than the budget of ${gb(budget)}: the last keys get "no room"`, fix: 'raise store.budget_gb as far as the free disk allows, or retire volumes' });
    if (i.freeBytes !== null && i.freeBytes - more < i.config.store.hostMinFreeGb * GIB)
      cap.push({ detail: `${gb(i.freeBytes)} free − ${unusedKeys} unused keys × ${quota} GB is below store.host_min_free_gb (${i.config.store.hostMinFreeGb} GB): no workspace could start`, fix: `free disk under ${i.config.store.images}, or revoke keys` });
  }

  // what a new account may do, as publishing.access and ai.access read the entry's keys (publishAccess.ts, aiAccess.ts)
  const { publish, ai } = i.config;
  const may = [
    ...(publish ? [(publish.access === 'everyone' ? signup.publish !== false : signup.publish === true) ? 'may publish' : 'may not publish'] : []),
    ...(ai ? [signup.aiDailyUsd === undefined || signup.aiDailyUsd === 'default' ? (signup.aiDailyUsd === 'default' || ai.access === 'everyone' ? 'halugraph AI as everyone else' : 'no halugraph AI') : signup.aiDailyUsd === 0 ? 'no halugraph AI' : `$${signup.aiDailyUsd} of halugraph AI a day`] : []),
  ];

  const warnOr = (w: { detail: string; fix: string }[], ok: string) => (w.length > 0 ? { status: 'warn' as const, detail: w.map((x) => x.detail).join('; '), fix: w.map((x) => x.fix).join('; ') } : { status: 'pass' as const, detail: ok });
  return {
    'signup-config': warnOr(conf, `${signup.open ? 'open' : 'closed'}, ${[`${quota} GB for a new account`, ...may].join(', ')}`),
    'signup-store': bad.length > 0 ? { status: 'fail', detail: bad.join('; '), fix: ownerOnly ? `chown the file to the owner of data_dir and chmod 0600 ${i.path}` : SIGNUP_REPAIR } : warnOr(warns, facts ? `${facts.accounts.length} account${facts.accounts.length === 1 ? '' : 's'}, ${facts.capacity.unusedKeys} unused key${facts.capacity.unusedKeys === 1 ? '' : 's'}` : ''),
    'signup-capacity': facts ? warnOr(cap, `${gb(facts.capacity.allocatedBytes)} of ${gb(facts.capacity.budgetBytes)} given out, ${facts.capacity.unusedKeys} unused keys × ${quota} GB fit`) : { status: 'skip', detail: 'the accounts cannot be read (see signup-store)' },
  };
}

/** *(spec §13.4)* Which directions of the network caps something asks for (`netCapsNeeded`). */
export interface NetCapsNeeded {
  down: boolean;
  up: boolean;
}

/**
 * *(spec §13.4)* Which bandwidth caps are configured (pure): a direction counts when cloud.yaml's `limits` sets it, when
 * any ACL entry overrides it, or when a running workspace network is labelled with it (it started while one was set).
 * `limits_max` is never read: it is always set (1000 / 500 by default). `aclEntries: null` (an ACL that failed its
 * check — the `acl` finding fails already) and `networks: null` (Docker does not answer) contribute nothing.
 */
export function netCapsNeeded(i: { limits?: { netDownMbit?: number; netUpMbit?: number }; aclEntries: readonly AclEntrySummary[] | null; networks: readonly ShapingTarget[] | null }): NetCapsNeeded {
  const entries = i.aclEntries ?? [];
  const networks = i.networks ?? [];
  return {
    down: i.limits?.netDownMbit !== undefined || entries.some((e) => e.netDownMbit !== undefined) || networks.some((n) => n.downMbit !== undefined),
    up: i.limits?.netUpMbit !== undefined || entries.some((e) => e.netUpMbit !== undefined) || networks.some((n) => n.upMbit !== undefined),
  };
}

const capsText = (t: ShapingTarget) => `${t.bridge}: down ${t.downMbit !== undefined ? `${t.downMbit} Mbit/s` : 'no cap'}, up ${t.upMbit !== undefined ? `${t.upMbit} Mbit/s` : 'no cap'}`;
const isCapped = (t: ShapingTarget) => t.downMbit !== undefined || t.upMbit !== undefined;
/** *(spec §13.4)* Why the uplink cap needs runc (net-modules' fix; the probe names it too). */
const UPLINK_RUNC_FIX = "the uplink cap needs docker.runtime: runc (gVisor takes the container's address into its own network stack): remove net_up_mbit (cloud.yaml and the ACL) or use runc";
/** *(spec §13.4)* An uplink missing this long after its container started is not a start still installing it. */
const UPLINK_YOUNG_MS = 30_000;
const SOURCE_ROUTE_FILE = '/proc/sys/net/ipv4/conf/all/accept_source_route';

/** *(halugraph AI)* The titles of its findings; while cloud.yaml has no `ai:` each is skipped. */
const AI_TITLES = {
  'ai-config': 'halugraph AI configuration',
  'ai-service': `halugraph AI service (${AI_UNIT})`,
  'cred:gemini-api-key': 'credential gemini-api-key',
  'ai-broker': `halugraph AI broker (${AI_CONTROL_SOCKET})`,
  'ai-groups': 'halugraph AI groups',
  'ai-run-dir': "halugraph AI sockets in wsd's run folder",
  'ai-ipv6': 'IPv6 route to Google (ai.upstream_ip: ipv6)',
  'ai-usage': `halugraph AI usage files (${AI_STATE_DIR})`,
  'ai-local': `halugraph AI's local model (${AI_LOCAL_SOCKET})`,
} as const;
type AiFindingId = keyof typeof AI_TITLES;

/**
 * *(brands, spec §13.18)* The AIs the brand lists (a pack with `agents` only): what they are, and whether the one the site pays for
 * really runs. `given`: cloud.yaml's `ai:`; `facts`: what `halugraphAiFindings` found out about it (not listed: only the broker's answer).
 */
export function brandAgentsFinding(brand: Pick<Brand, 'agents' | 'aiName'>, given: AiConfig | null, facts: Record<string, unknown> | undefined): Finding | null {
  const list = brand.agents;
  if (list === null) return null;
  const base = { id: 'brand-agents', title: 'the AIs the brand offers' };
  const offers = `offers: ${list.map((a) => (a === 'site' ? brand.aiName : OFFERED_AI_NAMES[a])).join(', ')}`;
  if (!list.includes('site')) {
    if (!given) return { ...base, status: 'pass', detail: offers };
    if ((facts?.broker as HelloAnswer | null | undefined)?.state.on) return { ...base, status: 'fail', detail: `${offers}; the AI broker still runs with an older list, which has site`, fix: 'sudo systemctl restart halugraph-ai.service halugraph-gateway.service' };
    return { ...base, status: 'warn', detail: `${offers}; ai: is not used: the brand does not list site (budgets in the ACL and signup.ai_daily_usd do nothing)`, fix: 'remove ai: from cloud.yaml, or add site to the agents of the brand pack' };
  }
  const broker = facts?.broker as HelloAnswer | null | undefined;
  const off = !given
    ? 'no ai: in cloud.yaml'
    : given.dailyBudgetMicroUsd === 0
      ? 'ai.daily_usd_per_user is 0'
      : facts?.price === null
        ? `no price for ${aiModelsOf(given).map((m) => m.model).join(' or ')} today`
        : !broker
          ? 'its broker does not answer'
          : broker.state.on
            ? null
            : cleanAiText(broker.state.reason).slice(0, 200);
  if (off === null) return { ...base, status: 'pass', detail: offers };
  const fix = 'turn it on (deploy/ornio/README.md, "halugraph AI"; the ai-* checks say what is missing), or take site off the agents of the brand pack';
  if (list.length === 1) return { ...base, status: 'fail', detail: `this brand offers only ${brand.aiName}, and it is off: nobody can build (${off})`, fix };
  return { ...base, status: 'warn', detail: `${offers}; ${brand.aiName} is off: ${off}`, fix };
}

/** The broker's `hello`, asked on its control socket; throws when nothing answers. */
async function askHello(deps: DoctorDeps) {
  return parseControlAnswer('hello', await (deps.aiControl ?? aiControlLine)(AI_CONTROL_SOCKET, encodeControlRequest({ verb: 'hello' })));
}

/** *(brands)* What the units of the gateway and the AI broker do not see of the host (`ProtectHome=`, `PrivateTmp=`). */
const HIDDEN_FROM_UNITS = ['/home', '/root', '/run/user', '/tmp', '/var/tmp'];

/** Every folder above `dir`, the root first. */
function foldersAbove(dir: string): string[] {
  const up = path.dirname(dir);
  return up === dir ? [] : [...foldersAbove(up), up];
}

/**
 * *(halugraph AI, spec §13.17 doctor)* The halugraph AI findings and `facts.ai` (see the module header). Never a
 * connection to Google (a DNS lookup and the routing table only), never the key's content in a finding or a fact;
 * under a workspace's `ai/` folder only `lstat`, and only through a real folder. `why`: what the skipped checks say without an `ai`.
 */
async function halugraphAiFindings(deps: DoctorDeps, config: CloudConfig, app: string, why = 'no ai: in cloud.yaml'): Promise<{ findings: Finding[]; facts?: Record<string, unknown> }> {
  const findings: Finding[] = [];
  const add = (id: AiFindingId, status: Status, detail: string, fix?: string) => findings.push({ id, status, title: AI_TITLES[id], detail, ...(fix !== undefined && (status === 'warn' || status === 'fail') ? { fix } : {}) });
  const ai = config.ai ?? null;
  if (!ai) {
    add('ai-config', 'skip', `halugraph AI is off (${why})`);
    for (const id of Object.keys(AI_TITLES).slice(1) as AiFindingId[]) add(id, 'skip', why);
    return { findings };
  }
  /** Each check in its own guard: a probe that throws fails that finding, never the others. */
  const guard = async (id: AiFindingId, fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (e) {
      add(id, 'fail', cleanAiText((e as Error).message).slice(0, 300), 'see the detail; rerun doctor after fixing it');
    }
  };
  /** Warnings and failures of one finding: every detail, each fix once. */
  const verdict = (id: AiFindingId, fails: readonly { detail: string; fix: string }[], warns: readonly { detail: string; fix: string }[], passDetail: string) => {
    const all = [...fails, ...warns];
    const fix = [...new Set(all.map((w) => w.fix))].join('; ');
    if (fails.length > 0) add(id, 'fail', all.map((w) => w.detail).join('; '), fix);
    else if (warns.length > 0) add(id, 'warn', all.map((w) => w.detail).join('; '), fix);
    else add(id, 'pass', passDetail);
  };
  const run = (file: string, args: string[]) => deps.runner.run(file, args, { timeoutMs: 10_000 });
  const now = deps.now();
  const day = utcDay(now);
  const offered = aiOffered(ai, day);
  const facts: Record<string, unknown> = {
    model: aiDefaultModel(ai, day),
    thinking: (offered[0]?.config ?? ai).thinking,
    models: aiModelsOf(ai).map((m) => ({ ...m, price: offered.find((x) => x.config.model === m.model)?.price ?? null })),
    access: ai.access,
    upstreamIp: ai.upstreamIp,
    dailyBudgetMicroUsd: ai.dailyBudgetMicroUsd,
    totalBudgetMicroUsd: ai.totalBudgetMicroUsd,
    day,
    price: offered[0]?.price ?? null,
    service: null,
    enabled: null,
    broker: null,
    ipv6: null,
    workspaces: null,
    usage: null,
  };

  // ai-config (pure)
  const c = aiConfigFinding(ai, { now, runtime: config.docker.runtime });
  add('ai-config', c.status, c.detail, c.fix);

  // ai-service: installed, running, enabled, the release's unit
  let active: string | null = null;
  let enabled = false;
  await guard('ai-service', async () => {
    const installed = (await deps.fileInfo(AI_UNIT_FILE)) !== null;
    const isActive = await run('systemctl', ['is-active', AI_UNIT]);
    active = isActive.stdout.trim().split('\n')[0] || null;
    const isEnabled = await run('systemctl', ['is-enabled', AI_UNIT]);
    enabled = isEnabled.code === 0 && /^enabled(-runtime)?$/.test(isEnabled.stdout.trim());
    facts.service = active;
    facts.enabled = enabled;
    if (!installed) {
      return add('ai-service', 'warn', `${AI_UNIT_FILE} is not installed`, `install it (${AI_STEP4}), then sudo systemctl daemon-reload && sudo systemctl enable --now ${AI_UNIT}`);
    }
    const warns: { detail: string; fix: string }[] = [];
    if (active !== 'active') warns.push({ detail: `systemctl is-active: ${active ?? '(no answer)'}`, fix: `sudo systemctl status halugraph-ai; journalctl -u halugraph-ai -n 50 says why (sudo systemctl enable --now ${AI_UNIT} starts it)` });
    else if (!enabled) warns.push({ detail: 'it runs, but is not enabled: it does not start at boot', fix: `sudo systemctl enable ${AI_UNIT}` });
    const released = await deps.readText(path.join(app, 'deploy', 'ornio', 'systemd', AI_UNIT));
    const same = released !== null && (await deps.readText(AI_UNIT_FILE)) === released;
    if (released !== null && !same) {
      warns.push({ detail: `${AI_UNIT_FILE} differs from this release's deploy/ornio/systemd/${AI_UNIT}`, fix: `review it and install it (${AI_STEP4}), then sudo systemctl daemon-reload && sudo systemctl restart halugraph-ai` });
    }
    verdict('ai-service', [], warns, `${active}, ${enabled ? 'enabled' : 'not enabled'}${same ? "; the release's unit" : ''}`);
  });

  // cred:gemini-api-key: root 0400, a key the broker takes — its content is read, judged and never shown
  await guard('cred:gemini-api-key', async () => {
    const FIX_WRITE = `write it as root 0400 (${AI_STEP4}: the .new + mv block), then sudo systemctl restart halugraph-ai`;
    const info = await deps.fileInfo(AI_KEY_FILE);
    if (!info) {
      if (enabled) return add('cred:gemini-api-key', 'fail', `${AI_KEY_FILE} is missing: ${AI_UNIT} cannot start`, FIX_WRITE);
      return add('cred:gemini-api-key', 'warn', `${AI_KEY_FILE} is missing (${AI_UNIT} is not enabled)`, FIX_WRITE);
    }
    if (info.isSymlink || !info.isFile) return add('cred:gemini-api-key', 'fail', `${AI_KEY_FILE} is not a regular file (not followed)`, `replace it with the key in a regular file, ${FIX_WRITE}`);
    if (info.uid !== 0 || (info.mode & 0o7777) !== 0o400) return add('cred:gemini-api-key', 'fail', `uid ${info.uid}, mode ${mode4(info)}`, `sudo chown root:root ${AI_KEY_FILE} && sudo chmod 0400 ${AI_KEY_FILE}`);
    const cap = 64 * 1024;
    const bytes = await (deps.readBytes ?? readBytesNoFollow)(AI_KEY_FILE, cap + 1);
    if (bytes === null) return add('cred:gemini-api-key', 'fail', `${AI_KEY_FILE} cannot be read`, FIX_WRITE);
    const problem = bytes.length > cap ? `has more than ${AI_KEY_MAX_BYTES} bytes` : geminiKeyProblem(bytes);
    if (problem) return add('cred:gemini-api-key', 'fail', `${AI_KEY_FILE} ${problem} (its content is not shown)`, `write the key again — only the key, on one line (${AI_STEP4}: the .new + mv block) —, then sudo systemctl restart halugraph-ai`);
    if (active === 'active' && (await deps.fileInfo(AI_KEY_LOADED)) === null) {
      return add('cred:gemini-api-key', 'warn', `the running ${AI_UNIT} has no ${AI_KEY_LOADED}: it runs off ("no gemini-api-key credential")`, `install the release's unit (its LoadCredential=gemini-api-key: line, ${AI_STEP4}), then sudo systemctl daemon-reload && sudo systemctl restart halugraph-ai`);
    }
    add('cred:gemini-api-key', 'pass', `${AI_KEY_FILE}: root 0400${active === 'active' ? '; loaded by the running service' : ''}`);
  });

  // ai-broker: hello on its control socket (the broker's own folder, never under a workspace's ai/)
  await guard('ai-broker', async () => {
    const FIX_ANSWER = 'sudo systemctl status halugraph-ai; journalctl -u halugraph-ai -n 50 says why (until it answers, users see "halugraph AI is off")';
    const shown = (text: string) => cleanAiText(text).slice(0, 200);
    let hello: HelloAnswer;
    try {
      const a = await askHello(deps);
      if (!a.ok) return add('ai-broker', 'warn', `the broker does not answer: ${a.code === 'malformed' ? shown(a.error) : `${a.code}: ${shown(a.error)}`}`, FIX_ANSWER);
      hello = a.answer;
    } catch (e) {
      return add('ai-broker', 'warn', `the broker does not answer: ${shown((e as Error).message)}`, FIX_ANSWER);
    }
    facts.broker = hello;
    const warns: { detail: string; fix: string }[] = [];
    if (!hello.state.on) {
      warns.push({ detail: `off: ${shown(hello.state.reason)}`, fix: 'see ai-config and cred:gemini-api-key; the broker reads cloud.yaml and the credential at its start: after a change, sudo systemctl restart halugraph-ai' });
    }
    const runs = (hello.models ?? [hello.model]).join(', ');
    const says = (hello.models ? aiOffered(ai, hello.day).map((m) => m.config.model) : [aiDefaultModel(ai, hello.day)]).join(', ') || 'none';
    if (runs !== says) warns.push({ detail: `the broker runs ${runs}, cloud.yaml says ${says}`, fix: 'sudo systemctl restart halugraph-ai (it reads its copy of cloud.yaml at its start)' });
    if (hello.version !== config.version) warns.push({ detail: `the broker runs ${shown(hello.version)}, this is ${config.version}`, fix: 'sudo systemctl restart halugraph-ai after a release (release.sh restarts it where it is enabled)' });
    verdict('ai-broker', [], warns, `on: ${runs}, day ${hello.day} (UTC), broker ${hello.version}`);
  });

  // ai-groups: the gateway reaches the broker's control socket, the broker never reaches wsd.sock
  const groupText = await deps.readText('/etc/group').catch(() => null);
  const groups = parseEtcGroup(groupText ?? '');
  const passwdText = (await deps.readText('/etc/passwd').catch(() => null)) ?? '';
  const users = parseEtcPasswd(passwdText);
  const gidHalugraph = groups.get('halugraph')?.gid;
  const gidAi = groups.get('halugraph-ai')?.gid;
  // wsd's own rule (passwdUserId): the uid it gives every ai/ folder — none, and it makes no ai/ folder
  const uidAi = passwdUserId(passwdText, 'halugraph-ai') ?? undefined;
  await guard('ai-groups', async () => {
    if (groupText === null) return add('ai-groups', 'fail', '/etc/group cannot be read', 'run doctor as root');
    const FIX_USERS = `sudo useradd --system --user-group --home-dir ${AI_STATE_DIR} --no-create-home --shell /usr/sbin/nologin halugraph-ai && sudo usermod -aG halugraph-ai halugraph (${AI_STEP4})`;
    const aiGroup = groups.get('halugraph-ai');
    const aiUser = users.get('halugraph-ai');
    const hg = groups.get('halugraph');
    const fails: { detail: string; fix: string }[] = [];
    if (!aiGroup) fails.push({ detail: 'no group halugraph-ai', fix: FIX_USERS });
    if (!aiUser) fails.push({ detail: 'no user halugraph-ai', fix: FIX_USERS });
    else if (uidAi === undefined) fails.push({ detail: `user halugraph-ai has uid ${aiUser.uid}: wsd makes no ai/ folder for it (never root)`, fix: `give it a system uid (sudo usermod -u <uid> halugraph-ai), then restart the workspaces (${AI_STEP4})` });
    if (aiGroup && !aiGroup.members.includes('halugraph')) fails.push({ detail: "halugraph is not in group halugraph-ai: the gateway cannot reach the broker's control socket", fix: 'sudo usermod -aG halugraph-ai halugraph, then sudo systemctl restart halugraph-gateway.service' });
    if (hg && (hg.members.includes('halugraph-ai') || aiUser?.gid === hg.gid)) {
      fails.push({ detail: 'halugraph-ai is in group halugraph: the broker could reach wsd.sock', fix: 'sudo gpasswd -d halugraph-ai halugraph (and sudo usermod -g halugraph-ai halugraph-ai where it is the primary group): the broker must never reach wsd.sock; then sudo systemctl restart halugraph-ai' });
    }
    if (fails.length > 0 || !aiGroup) return verdict('ai-groups', fails, [], '');
    const main = await run('systemctl', ['show', '--property=MainPID', '--value', GATEWAY_UNIT]);
    const pid = main.code === 0 && /^\d+$/.test(main.stdout.trim()) ? Number(main.stdout.trim()) : 0;
    let gateway: string;
    if (pid === 0) gateway = 'the gateway is not running (it gets the group at its start)';
    else {
      const status = await deps.readText(`/proc/${pid}/status`);
      const own = status === null ? null : procGroups(status);
      if (own === null) gateway = `the running gateway's groups (pid ${pid}) cannot be read`;
      else if (!own.includes(aiGroup.gid)) return add('ai-groups', 'warn', `the running gateway (pid ${pid}) is not in group halugraph-ai yet`, 'sudo systemctl restart halugraph-gateway.service (it gets the group at its start)');
      else gateway = `the running gateway (pid ${pid}) has the group`;
    }
    add('ai-groups', 'pass', `halugraph-ai (gid ${aiGroup.gid}) lists halugraph; halugraph-ai is not in group halugraph; ${gateway}`);
  });

  // ai-run-dir: wsd's run folder, its ws/ and each running workspace's ai/ — lstat only, never a connect
  await guard('ai-run-dir', async () => {
    const runDir = path.posix.dirname(config.docker.wsdSocket);
    const ws = `${runDir}/ws`;
    const fails: { detail: string; fix: string }[] = [];
    const warns: { detail: string; fix: string }[] = [];
    const groupName = (gid: number | undefined) => (gid === undefined ? '?' : gid === 0 ? 'root' : gid === gidHalugraph ? 'halugraph' : gid === gidAi ? 'halugraph-ai' : String(gid));
    const owner = (i: FileInfo) => `${i.uid === 0 ? 'root' : i.uid}:${groupName(i.gid)}`;
    const isDir = (i: FileInfo) => !i.isSymlink && !i.isFile && i.isDir !== false;
    const FIX_WSD = `restart halugraph-wsd after the release (it sets these modes at its start); ${AI_TMPFILES_FILE} sets them at boot`;
    const FIX_MOVE = 'move it away and restart halugraph-wsd (it makes the folder itself)';
    const top = await deps.fileInfo(runDir);
    let open = false;
    if (!top) warns.push({ detail: `${runDir} is missing (wsd makes it at its start)`, fix: `start halugraph-wsd; ${AI_TMPFILES_FILE} makes it at boot` });
    else if (!isDir(top)) fails.push({ detail: `${runDir} is not a directory (not followed)`, fix: FIX_MOVE });
    else {
      const ownerOk = top.uid === 0 && (top.gid === undefined || gidHalugraph === undefined || top.gid === gidHalugraph);
      if ((top.mode & 0o7777) !== 0o751 || !ownerOk) warns.push({ detail: `${runDir}: mode ${mode4(top)}${ownerOk ? '' : ` ${owner(top)}`}, not 0751 root:halugraph`, fix: FIX_WSD });
      const w = await deps.fileInfo(ws);
      if (!w) fails.push({ detail: `${ws} is missing: ${AI_UNIT} cannot start (ReadWritePaths) and no workspace runs`, fix: `sudo systemd-tmpfiles --create ${AI_TMPFILES_FILE} (install it first: ${AI_STEP4}), or restart halugraph-wsd` });
      else if (!isDir(w)) fails.push({ detail: `${ws} is not a directory (not followed)`, fix: FIX_MOVE });
      else {
        open = true;
        // others need x: the workspaces (other users) pass through it to their own ai/ socket
        if ((w.mode & 0o001) === 0) fails.push({ detail: `${ws}: mode ${mode4(w)} — others cannot pass through it, so no workspace reaches its halugraph AI socket`, fix: `sudo chmod 0711 ${ws} (wsd sets it at its start: restart halugraph-wsd after the release)` });
        else if ((w.mode & 0o7777) !== 0o711 || w.uid !== 0 || (w.gid !== undefined && w.gid !== 0)) warns.push({ detail: `${ws}: mode ${mode4(w)}${w.uid === 0 && (w.gid ?? 0) === 0 ? '' : ` ${owner(w)}`}, not 0711 root:root`, fix: FIX_WSD });
      }
    }
    // the tmpfiles snippet: as released (a release without one has nothing to compare)
    const releasedTmp = await deps.readText(path.join(app, 'deploy', 'ornio', 'tmpfiles', 'halugraph.conf'));
    const FIX_TMP = `sudo install -m 0644 /opt/halugraph/current/deploy/ornio/tmpfiles/halugraph.conf ${AI_TMPFILES_FILE}`;
    let tmpOk = false;
    if (releasedTmp !== null) {
      const installed = await deps.readText(AI_TMPFILES_FILE);
      if (installed === null) warns.push({ detail: `${AI_TMPFILES_FILE} is not installed: after a reboot wsd's run folder gets its modes only when halugraph-wsd starts`, fix: FIX_TMP });
      else if (installed !== releasedTmp) warns.push({ detail: `${AI_TMPFILES_FILE} differs from this release's deploy/ornio/tmpfiles/halugraph.conf`, fix: FIX_TMP });
      else tmpOk = true;
    }
    // per running workspace (wsd's status: numbers only)
    const perWs: string[] = [];
    const links: { detail: string; fix: string }[] = [];
    let running: string | null = null;
    if (open) {
      let rows: { user: number; seq: number }[] | null;
      try {
        rows = await (deps.wsdStatus ?? realWsdStatus)(config);
      } catch {
        rows = null;
      }
      if (rows === null) warns.push({ detail: "wsd does not answer: the running workspaces' ai/ folders are not checked", fix: 'see the firewall check (wsd answers on its admin socket); run doctor as root' });
      else if (rows.length === 0) {
        facts.workspaces = [];
        running = 'no workspace running';
      }
      else {
        const unixText = await deps.readText('/proc/net/unix');
        const listeners = unixText === null ? null : unixListeners(unixText);
        if (listeners === null) warns.push({ detail: '/proc/net/unix cannot be read: whether the broker listens is not checked', fix: 'run doctor as root' });
        const OLDER = uidAi === undefined ? 'wsd reads no usable user halugraph-ai: see ai-groups' : 'started by an older wsd, or before user halugraph-ai existed: restarts get it';
        const seen: { seq: number; listening: boolean }[] = [];
        for (const seq of [...new Set(rows.map((r) => r.seq))].filter((n) => Number.isSafeInteger(n) && n >= 0 && n <= MAX_SEQ).sort((a, b) => a - b)) {
          const dir = `${ws}/${seq}/${AI_SOCKET_DIR}`;
          const sock = `${dir}/${AI_SOCKET_NAME}`;
          const listens = listeners?.has(sock) ?? false;
          const info = await deps.fileInfo(dir);
          if (!info) perWs.push(`#${seq}: no ai/ folder (${OLDER})`);
          else if (info.isSymlink) perWs.push(`#${seq}: ai/ is a symbolic link (not followed): wsd puts a folder there at the workspace's next start`);
          else if (!isDir(info)) perWs.push(`#${seq}: ai/ is not a folder: wsd puts one there at the workspace's next start`);
          else {
            // the broker owns it and binds there; the workspace's gid (the one workspace.key has) only passes
            // through; no other host account (the gateway's user, Apache's) gets anything
            const wsGid = workspaceUid(config.docker.uidBase, seq);
            const ownerOk = (uidAi === undefined || info.uid === uidAi) && (info.gid === undefined || info.gid === wsGid);
            const who = `${info.uid === 0 ? 'root' : info.uid === uidAi ? 'halugraph-ai' : info.uid}:${info.gid === wsGid ? wsGid : groupName(info.gid)}`;
            if ((info.mode & 0o7777) !== AI_DIR_MODE || !ownerOk) perWs.push(`#${seq}: ai/ is ${mode4(info)} ${who}, not 0710 halugraph-ai:${wsGid} (${OLDER})`);
            // lstat only, and only through a real folder: an lstat of ai/gemini.sock would follow a link at ai/
            const s = await deps.fileInfo(sock);
            if (s?.isSymlink) links.push({ detail: `#${seq}: ai/gemini.sock is a symbolic link (not followed)`, fix: `sudo rm ${sock} (rm removes a link, never its target), then restart the workspace` });
            else if (s && !s.isSocket) perWs.push(`#${seq}: ai/gemini.sock is not a socket`);
            else if (!s && listens) perWs.push(`#${seq}: the broker listens on ai/gemini.sock, but the file is gone`);
          }
          if (listeners !== null && !listens) perWs.push(`the broker does not listen for #${seq}`);
          seen.push({ seq, listening: listens });
        }
        facts.workspaces = seen;
        const listening = seen.filter((w) => w.listening).map((w) => `#${w.seq}`);
        running = listening.length > 0 ? `the broker listens for ${listening.join(', ')}` : 'the broker listens for no workspace';
      }
    }
    const FIX_RESTART = `restart the workspace (Restart workspace in the UI, or sudo halugraph-cloud workspaces stop <login>): wsd makes its ai/ at each start, and the broker listens within a minute of the gateway's next sync; journalctl -u halugraph-ai names a socket it cannot make`;
    const wsWarns = [...links, ...perWs.map((detail) => ({ detail, fix: FIX_RESTART }))];
    verdict('ai-run-dir', fails, [...warns, ...wsWarns], [`${runDir} 0751 root:halugraph, ws/ 0711 root:root${tmpOk ? `, ${AI_TMPFILES_FILE} as released` : ''}`, ...(running ? [running] : [])].join('; '));
  });

  // ai-ipv6: Google's name has an IPv6 address and the host an IPv6 default route — DNS and the routing table only
  if (ai.upstreamIp !== 'ipv6') add('ai-ipv6', 'skip', `upstream_ip: ${ai.upstreamIp}`);
  else {
    await guard('ai-ipv6', async () => {
      const lookup = await run('getent', ['ahostsv6', AI_GOOGLE_HOST]);
      const addresses = lookup.code === 0 ? ahostsV6Addresses(lookup.stdout) : [];
      const route = await run('ip', ['-6', 'route', 'show', 'default']);
      const routeLine = route.code === 0 ? (route.stdout.split('\n').map((l) => l.trim()).find((l) => l !== '') ?? null) : null;
      facts.ipv6 = { addresses: addresses.slice(0, 4), route: routeLine };
      const problems: string[] = [];
      if (addresses.length === 0) problems.push(`no IPv6 address for ${AI_GOOGLE_HOST} (getent ahostsv6)`);
      if (route.code !== 0) problems.push(`ip -6 route show default failed (${(route.stderr || route.stdout).trim().slice(0, 200) || `exit ${route.code}`})`);
      else if (routeLine === null) problems.push('no IPv6 default route (ip -6 route show default prints nothing)');
      const FIX = "this host has no IPv6 route to Google: set ai.upstream_ip: ipv4 (and restrict the key to this host's IPv4 address, which workspaces share), then sudo systemctl restart halugraph-ai";
      if (problems.length > 0) return add('ai-ipv6', 'fail', problems.join('; '), FIX);
      add('ai-ipv6', 'pass', `${AI_GOOGLE_HOST}: ${addresses.slice(0, 4).join(', ')}; ${routeLine}`);
    });
  }

  // ai-usage: the broker's state folder and its usage files (read without following a link; never written)
  await guard('ai-usage', async () => {
    const info = await deps.fileInfo(AI_STATE_DIR);
    if (!info) return add('ai-usage', 'skip', `${AI_STATE_DIR} is not made yet: systemd makes it at ${AI_UNIT}'s first start`);
    if (info.isSymlink || info.isFile || info.isDir === false) return add('ai-usage', 'warn', `${AI_STATE_DIR} is not a directory (not followed)`, `move it away and restart halugraph-ai: systemd makes ${AI_STATE_DIR} (StateDirectory=, halugraph-ai 0700)`);
    const warns: { detail: string; fix: string }[] = [];
    const aiUid = users.get('halugraph-ai')?.uid;
    if ((info.mode & 0o7777) !== 0o700 || (aiUid === undefined ? info.uid === 0 : info.uid !== aiUid)) {
      warns.push({ detail: `${AI_STATE_DIR}: uid ${info.uid}, mode ${mode4(info)} (halugraph-ai 0700 expected)`, fix: `sudo chown halugraph-ai:halugraph-ai ${AI_STATE_DIR} && sudo chmod 0700 ${AI_STATE_DIR} (systemd sets it at the unit's start: StateDirectoryMode=0700)` });
    }
    const names = (await (deps.listDir ?? listDirNoFollow)(AI_STATE_DIR)) ?? [];
    const damagedToday = names.filter((n) => n.startsWith(`usage-${day}.damaged-`) && /^usage-\d{4}-\d{2}-\d{2}\.damaged-\d+\.json$/.test(n)).sort();
    if (damagedToday.length > 0) {
      warns.push({
        detail: `the usage file of ${day} was damaged (${damagedToday.join(', ')}): halugraph AI is closed for everyone until 00:00 UTC`,
        fix: `deploy/ornio/README.md "halugraph AI": "A damaged usage file" (look first: sudo halugraph-cloud ai usage --day ${day}; reopening the day at $0.00 is the operator's decision)`,
      });
    }
    const files = names.filter((n) => /^usage-\d{4}-\d{2}-\d{2}\.json$/.test(n)).sort();
    const read = deps.readGatewayFile ?? readGatewayFileNoFollow;
    const FIX_FILE = 'the broker writes its files itself: move this one away and restart halugraph-ai';
    for (const name of files.slice(0, 64)) {
      const r = await read(path.join(AI_STATE_DIR, name), AI_FILE_MAX_BYTES);
      if (!r.ok) {
        const why = { missing: null, link: 'is a symbolic link (not followed)', 'not-regular': 'is not a regular file (not opened)', 'too-large': `is larger than ${AI_FILE_MAX_BYTES / MIB} MiB (not read)`, unreadable: 'cannot be read' }[r.problem];
        if (why) warns.push({ detail: `${name} ${why}`, fix: FIX_FILE });
        continue;
      }
      let schema: unknown;
      try {
        schema = (JSON.parse(r.text) as { schema?: unknown } | null)?.schema;
      } catch {
        warns.push({ detail: `${name} is not valid JSON (at its next start the broker sets it aside and closes that day)`, fix: `deploy/ornio/README.md "halugraph AI": "A damaged usage file"` });
        continue;
      }
      if (typeof schema === 'number' && schema > AI_USAGE_SCHEMA) {
        warns.push({
          detail: `${name} has schema ${schema}, newer than this release's ${AI_USAGE_SCHEMA}: a later release wrote it (the broker stays off and never overwrites it)`,
          fix: 'switch back to the release that wrote it (sudo sh /opt/halugraph/current/deploy/ornio/release.sh --rollback <that release>), or stop halugraph-ai and move the file away (that day restarts at $0.00)',
        });
      }
    }
    facts.usage = { files: files.length, damagedToday };
    verdict('ai-usage', [], warns, `halugraph-ai 0700; ${files.length} usage file${files.length === 1 ? '' : 's'}, none of a newer schema; nothing damaged today`);
  });
  // ai-local: the tunnel's folder and socket (lstat only) and the last state the broker told ai-broker's hello
  const local = ai.local;
  if (!local) add('ai-local', 'skip', 'no ai.local in cloud.yaml');
  else {
    await guard('ai-local', async () => {
      const dir = path.posix.dirname(AI_LOCAL_SOCKET);
      const fails: { detail: string; fix: string }[] = [];
      const warns: { detail: string; fix: string }[] = [];
      const FIX_DIR = `sudo install -m 0644 /opt/halugraph/current/deploy/ornio/tmpfiles/${AI_LOCAL_TMPFILES} /etc/tmpfiles.d/ && sudo systemd-tmpfiles --create /etc/tmpfiles.d/${AI_LOCAL_TMPFILES}`;
      const FIX_LINK = `nothing, if that computer is off; else, on it: systemctl status halugraph-tunnel, and the model server (${AI_LOCAL_RUNBOOK})`;
      const group = groups.get(AI_LOCAL_USER);
      const info = await deps.fileInfo(dir);
      if (!group || !users.has(AI_LOCAL_USER)) warns.push({ detail: `no account ${AI_LOCAL_USER}: the tunnel is not set up`, fix: AI_LOCAL_RUNBOOK });
      else {
        // whoever passes the folder reaches the model server without the broker's checks
        const primary = [...users].filter(([, u]) => u.gid === group.gid).map(([name]) => name);
        for (const name of new Set([...group.members, ...primary])) {
          if (name !== AI_LOCAL_USER) fails.push({ detail: `${name} is in group ${AI_LOCAL_USER}: it reaches the model server past the broker`, fix: `sudo gpasswd -d ${name} ${AI_LOCAL_USER} (sudo usermod -g where it is the primary group), then restart what runs as ${name}` });
        }
        if (!info) warns.push({ detail: `${dir} is missing`, fix: FIX_DIR });
        else if (info.isSymlink || info.isDir === false) fails.push({ detail: `${dir} is not a folder (not followed)`, fix: `look who made it, move it away, then ${FIX_DIR}` });
        else {
          const nameOf = (id: number | undefined, known: Map<string, { uid?: number; gid: number }>, key: 'uid' | 'gid') => (id === 0 ? 'root' : ([...known].find(([, v]) => v[key] === id)?.[0] ?? String(id ?? '?')));
          if ((info.mode & 0o7777) !== 0o770 || info.uid !== uidAi || (info.gid !== undefined && info.gid !== group.gid)) {
            fails.push({ detail: `${dir} is ${mode4(info)} ${nameOf(info.uid, users, 'uid')}:${nameOf(info.gid, groups, 'gid')}, not 0770 halugraph-ai:${AI_LOCAL_USER}`, fix: FIX_DIR });
          }
          const s = await deps.fileInfo(AI_LOCAL_SOCKET);
          const FIX_SOCK = `only the tunnel should write there: look who made it, sudo rm ${AI_LOCAL_SOCKET}, then restart halugraph-tunnel on the model's computer`;
          if (!s) warns.push({ detail: `no ${AI_LOCAL_SOCKET}: the tunnel has not connected`, fix: FIX_LINK });
          else if (s.isSymlink) fails.push({ detail: `${AI_LOCAL_SOCKET} is a symbolic link (not followed)`, fix: FIX_SOCK });
          else if (!s.isSocket) fails.push({ detail: `${AI_LOCAL_SOCKET} is not a socket`, fix: FIX_SOCK });
          else if ((s.mode & 0o002) === 0) fails.push({ detail: `${AI_LOCAL_SOCKET} is ${mode4(s)}: the broker cannot connect`, fix: `StreamLocalBindMask 0111 in sshd's block for ${AI_LOCAL_USER} (${AI_LOCAL_RUNBOOK}), reload sshd, then restart halugraph-tunnel on the model's computer` });
        }
      }
      const hello = facts.broker as HelloAnswer | null;
      const state = hello?.local?.state ?? null;
      facts.local = { state };
      if (!hello) warns.push({ detail: `${local.name}: its state is not known, the broker does not answer`, fix: 'see ai-broker' });
      else if (state === null) warns.push({ detail: 'the broker runs without ai.local', fix: 'sudo systemctl restart halugraph-ai (it reads its copy of cloud.yaml at its start; Gemini requests that are not done after 30 s are ended)' });
      else if (state === 'off') warns.push({ detail: `${local.name} cannot be reached: its computer may be off`, fix: FIX_LINK });
      else if (state === 'starting') warns.push({ detail: `${local.name} is not ready yet`, fix: `wait, or look at the model server (${AI_LOCAL_RUNBOOK})` });
      verdict('ai-local', fails, warns, `${local.name}: ready; ${dir} 0770 halugraph-ai:${AI_LOCAL_USER}`);
    });
  }
  return { findings, facts };
}

/** *(halugraph AI)* wsd's `status` on its admin socket, reduced to user ids and numbers (never a workspace key). */
async function realWsdStatus(config: CloudConfig): Promise<{ user: number; seq: number }[]> {
  return (await createWsdClient(adminSocketPath(config.docker.wsdSocket)).status()).map((r) => ({ user: r.user, seq: r.seq }));
}

export async function doctor(deps: DoctorDeps, o: DoctorOptions): Promise<DoctorReport> {
  const findings: Finding[] = [];
  const facts: Record<string, unknown> = {};
  const add = (f: Finding) => findings.push(f);
  const pass = (id: string, title: string, detail?: string) => add({ id, status: 'pass', title, ...(detail ? { detail } : {}) });
  const warn = (id: string, title: string, detail: string, fix: string) => add({ id, status: 'warn', title, detail, fix });
  const fail = (id: string, title: string, detail: string, fix: string) => add({ id, status: 'fail', title, detail, fix });
  const skip = (id: string, title: string, detail: string) => add({ id, status: 'skip', title, detail });
  const guard = async (id: string, title: string, fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (e) {
      fail(id, title, (e as Error).message, 'see the detail; rerun doctor after fixing it');
    }
  };

  // configuration
  let config: CloudConfig;
  let pack: BrandPack | null = null;
  /** The brand pack once its check read it (through a function: the check's closure sets it). */
  const packNow = (): BrandPack | null => pack;
  try {
    config = await deps.loadConfig(o.configPath);
    pass('config', `configuration ${o.configPath}`);
  } catch (e) {
    fail('config', `configuration ${o.configPath}`, (e as Error).message, 'fix cloud.yaml (spec §13.9) — every other check needs it');
    return { findings, facts, exitCode: exitCodeOf(findings) };
  }
  // (brands, spec §13.18) only while cloud.yaml names a pack; what is wrong with it, as the gateway's start sees it
  if (config.brandDir !== undefined) {
    const dir = config.brandDir;
    const fixPack = 'put a pack that passes halugraph-cloud brand check --strict in place (deploy/ornio/README.md, "A brand of your own"), then restart halugraph-gateway.service';
    await guard('brand', `brand ${dir}`, async () => {
      const r = await (deps.readBrand ?? readBrandPack)(dir, { rootOnly: config.backend === 'docker' });
      if (!r.ok) return fail('brand', `brand ${dir}`, `${r.problem}; the gateway does not start with it`, fixPack);
      pack = r.pack;
      facts.brand = { name: r.pack.brand.name, dir: r.pack.dir, problems: r.pack.problems.length, ...(r.pack.brand.agents ? { offers: r.pack.brand.agents } : {}) };
      // the gateway (user halugraph) reads root's files through the "others" bits; doctor is root and reads anything
      const closed: string[] = [];
      for (const name of ['', ...Object.keys(PACK_FILES), OG_FILE, OG_FILE_2X]) {
        const file = path.join(r.pack.dir, name);
        const info = await deps.fileInfo(file);
        if (info && (info.mode & (name === '' ? 0o001 : 0o004)) === 0) closed.push(file);
      }
      if (closed.length > 0) return fail('brand', `brand ${dir}`, `the gateway cannot read ${closed.join(', ')}`, `chmod 0755 ${r.pack.dir} && chmod 0644 ${r.pack.dir}/*`);
      const places = [...new Set([dir, r.pack.dir])];
      const hidden = config.backend === 'docker' ? places.filter((p) => HIDDEN_FROM_UNITS.some((h) => p === h || p.startsWith(`${h}/`))) : [];
      if (hidden.length > 0) return fail('brand', `brand ${dir}`, `halugraph-gateway.service and halugraph-ai.service do not see ${hidden.join(', ')}`, 'put the pack elsewhere, for example below /opt (deploy/ornio/README.md, "A brand of your own")');
      const shut: string[] = [];
      for (const folder of new Set(places.flatMap(foldersAbove))) {
        const info = await deps.fileInfo(folder);
        if (info && (info.mode & 0o001) === 0) shut.push(folder);
      }
      if (shut.length > 0) return fail('brand', `brand ${dir}`, `the gateway cannot read ${shut.join(', ')}`, `chmod o+x ${shut.join(' ')}`);
      const problems = r.pack.problems.filter((p) => p.kind !== 'note');
      if (problems.length === 0) return pass('brand', `brand ${dir}`, r.pack.brand.name);
      const shown = problems.slice(0, 12).map((p) => `${p.key} ${p.message}`).join('; ');
      warn('brand', `brand ${dir}`, `${r.pack.brand.name}: ${shown}${problems.length > 12 ? `; and ${problems.length - 12} more` : ''}`, fixPack);
    });
    const read = packNow();
    if (read) config = { ...config, brand: read.brand };
  }
  // (brands) a paid AI the brand does not list is off for everybody: from here on this configuration has none
  const givenAi = config.ai ?? null;
  const unlisted = givenAi !== null && siteAi(config) === null;
  if (unlisted) config = { ...config, ai: null };
  const cfgInfo = await deps.fileInfo(o.configPath);
  if (cfgInfo && (cfgInfo.uid !== 0 || (cfgInfo.mode & 0o027) !== 0)) warn('config-mode', 'cloud.yaml owner and mode', `uid ${cfgInfo.uid}, mode ${(cfgInfo.mode & 0o777).toString(8)}`, `chown root:halugraph ${o.configPath} && chmod 0640 ${o.configPath}`);
  if (config.backend !== 'docker') warn('backend', 'backend', `backend: ${config.backend}`, 'doctor checks a docker deployment; the process backend is for development only');
  if (config.previewSameSite) warn('preview-domain', 'preview domain', `${config.previewDomain} is same-site with ${config.publicUrl}`, 'use a separate registrable domain for previews (spec §13.7)');
  else pass('preview-domain', 'preview domain is a separate site');

  // (spec §13.13) published sites: every check of them is skipped while publish_domain is unset
  const pub = config.publish ?? null;
  const PUBLISH_OFF = 'publish_domain unset';
  const sitesDir = path.join(config.dataDir ?? '/var/lib/halugraph', 'sites');
  let aclEntries: AclEntrySummary[] | null = null;
  /** The ACL's entries once its check passed (read through a function: the check's closure sets them). */
  const aclEntriesNow = (): AclEntrySummary[] | null => aclEntries;
  let sitesInspection: Promise<SitesInspection> | null = null;
  const inspectSites = () => (sitesInspection ??= inspectSitesDir(deps, sitesDir));

  const passwordMode = config.auth === 'password';
  // (spec §13.3 Sign-up with a CD-Key) asked once, and only when there is something to ask about
  const signupDir = `${config.dataDir}/gateway`;
  const signupPath = `${signupDir}/signup.json`;
  const signupInfo = passwordMode ? await signupFileInfo(deps, signupDir, signupPath).catch(() => null) : null;
  const signupAsk: SignupFactsResult | null =
    passwordMode && (config.signup || signupInfo)
      ? await (deps.signupFacts ? deps.signupFacts(o.configPath) : Promise.resolve({ ok: false as const, error: 'not asked' })).catch((e: unknown) => ({ ok: false as const, error: (e as Error).message }))
      : null;
  const signupAccounts = signupAsk?.ok && signupAsk.facts.problem === undefined ? signupAsk.facts.accounts : [];
  const signedUp = new Set(config.signup ? signupAccounts.map((a) => a.login) : []);
  const noApp = 'auth: password — no GitHub App (spec §13.3 Password sign-in)';
  if (passwordMode) {
    warn('auth', 'password sign-in (auth: password)', 'password sign-in is meant for demos: the ACL holds password hashes, there is no GitHub account behind a login, and Push needs each user’s own git credentials in their workspace', 'for real users create the GitHub App and set auth: github with github: in cloud.yaml (spec §13.3, deploy/ornio/README.md)');
  }

  // ACL
  await guard('acl', 'ACL', async () => {
    const r = await deps.checkAcl(config);
    if (r.error) fail('acl', `ACL ${config.aclPath}`, r.error, `fix the file (halugraph-cloud acl check ${config.aclPath}); it must be root:halugraph 0640`);
    else {
      aclEntries = r.entries ?? null;
      pass('acl', `ACL ${config.aclPath}`, `${r.users ?? 0} users`);
      if (passwordMode) {
        const pw = r.passwords ?? { missing: [], invalid: [] };
        if (pw.invalid.length > 0) {
          fail('acl-passwords', 'ACL password hashes', pw.invalid.map((i) => `${i.login}: ${i.error}`).join('; '), `set a new password: ${pw.invalid.map((i) => `halugraph-cloud acl passwd ${i.login}`).join('; ')}`);
        }
        // (spec §13.3 Sign-up with a CD-Key) a login that signed up has its password in the accounts file
        const missing = pw.missing.filter((l) => !signedUp.has(l.toLowerCase()));
        if (missing.length > 0) {
          warn('acl-passwords', 'ACL password hashes', `${missing.join(', ')} ${missing.length === 1 ? 'has' : 'have'} no password and cannot sign in`, `set one: ${missing.map((l) => `halugraph-cloud acl passwd ${l}`).join('; ')} (or remove the entry)`);
        }
        if (pw.invalid.length === 0 && missing.length === 0) pass('acl-passwords', 'ACL password hashes', 'every user has a usable hash');
      }
    }
  });

  // (spec §13.3 Sign-up with a CD-Key) the accounts made with a CD-Key
  if (!config.signup) {
    for (const [id, title] of SIGNUP_CHECKS) skip(id, title, 'no signup: in cloud.yaml');
    await guard('signup-off', 'accounts made with a CD-Key', async () => {
      if (!signupAsk) return;
      if (!signupAsk.ok || signupAsk.facts.problem !== undefined) return warn('signup-off', 'accounts made with a CD-Key', `cloud.yaml has no signup:, and what ${signupPath} holds cannot be read: ${signupAsk.ok ? signupAsk.facts.problem : signupAsk.error}`, SIGNUP_REPAIR);
      const n = signupAsk.facts.accounts.length;
      if (n > 0) warn('signup-off', 'accounts made with a CD-Key', `${n} account${n === 1 ? '' : 's'}, but cloud.yaml has no signup:, so nobody can sign in with ${n === 1 ? 'it' : 'them'} (their data stays)`, 'put the signup: block back (open: false keeps sign-up closed) and restart halugraph-gateway.service');
    });
  } else {
    const f = signupFindings({ config, facts: signupAsk ?? { ok: false, error: 'not asked' }, file: signupInfo, path: signupPath, dataUid: (await deps.fileInfo(config.dataDir).catch(() => null))?.uid ?? null, aclEntries, freeBytes: await deps.statfs(config.store.images).then((s) => s.bavail * s.bsize, () => null) });
    for (const [id, title] of SIGNUP_CHECKS) {
      const x = f[id];
      if (x.status === 'pass') pass(id, title, x.detail);
      else if (x.status === 'skip') skip(id, title, x.detail);
      else (x.status === 'fail' ? fail : warn)(id, title, x.detail, x.fix ?? '');
    }
    if (signupAsk?.ok && signupAsk.facts.problem === undefined) facts.signup = signupFactsSummary(signupAsk.facts);
  }

  // (spec §13.13) who may publish, and what the sites hold
  if (!pub) skip('publish-config', 'publishing', PUBLISH_OFF);
  else {
    await guard('publish-config', `publishing on ${pub.domain}`, async () => {
      const { summary, featuredPins } = await inspectSites();
      const may = aclEntries === null ? null : withSignedUp(aclEntries, signupAccounts, config.signup).filter((e) => publishLoginProblem(e.login, pub.domain) === null && (pub.access === 'everyone' ? e.publish !== false : e.publish === true)).length;
      const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
      const facts = [
        `publishing on ${pub.domain}: access ${pub.access}`,
        may === null ? '? users may publish' : `${plural(may, 'user')} may publish`,
        summary?.ok ? `${plural(summary.sites, 'site')}, ${(summary.bytes / MIB).toFixed(1)} MB` : 'sites unknown (see sites-dir)',
      ].join(', ');
      const warnings: { detail: string; fix: string }[] = [];
      if (pub.access === 'everyone') {
        // (featured, spec §13.16) the apex frames works under <d> itself while pins exist
        const apex = (featuredPins ?? 0) > 0 ? `, and the Featured page shows works under ${pub.domain} itself (§13.16)` : '';
        warnings.push({
          detail: `until ${pub.domain} is on the Public Suffix List in stable browsers, every user's site is one site — §13.13${apex}`,
          fix: 'keep publishing.access: acl until the PSL entry ships (expected on ornio, which runs everyone by the host owner\'s decision of 2026-10-02; deploy/ornio/README.md)',
        });
      }
      const unpinned = (aclEntries ?? []).filter((e) => e.kind === 'github' && e.id === undefined).map((e) => e.login);
      if (unpinned.length > 0) {
        warnings.push({
          detail: `GitHub ACL entries without id: ${unpinned.join(', ')} — a GitHub rename picks the host (the next holder of a login gets <login>.${pub.domain})`,
          fix: `add each one's numeric GitHub id (id:) to the ACL (curl -fsS https://api.github.com/users/<login>: its "id")`,
        });
      }
      const title = `publishing on ${pub.domain}`;
      if (warnings.length > 0) warn('publish-config', title, [facts, ...warnings.map((w) => w.detail)].join('; '), warnings.map((w) => w.fix).join('; '));
      else pass('publish-config', title, facts);
    });
  }

  // credentials (auth: password needs only the session key)
  for (const name of ['github-client-secret', 'session-key', 'github-app-key']) {
    if (passwordMode && name !== 'session-key') {
      skip(`cred:${name}`, `credential ${name}`, `not needed: ${noApp}`);
      continue;
    }
    const file = path.join(CREDENTIALS_DIR, name);
    const info = await deps.fileInfo(file);
    if (!info || !info.isFile) fail(`cred:${name}`, `credential ${name}`, `${file} is missing`, `create it (deploy/ornio/README.md) as root 0400`);
    else if (info.uid !== 0 || (info.mode & 0o377) !== 0) fail(`cred:${name}`, `credential ${name}`, `uid ${info.uid}, mode ${(info.mode & 0o777).toString(8)}`, `chown root:root ${file} && chmod 0400 ${file}`);
    else pass(`cred:${name}`, `credential ${name}`);
  }
  await guard('secrets', "the gateway's secrets", async () => {
    await deps.loadGatewaySecrets(config, CREDENTIALS_DIR);
    pass('secrets', "the gateway's secrets load");
  });

  // GitHub App
  const keyPem = passwordMode ? null : await deps.readText(path.join(CREDENTIALS_DIR, 'github-app-key'));
  if (passwordMode) skip('github-app', 'GitHub App', noApp);
  else if (keyPem) {
    await guard('github-app', 'GitHub App', async () => {
      const app = deps.githubApp(config, keyPem);
      const info = await app.appInfo();
      facts.githubApp = info;
      if (info.id !== config.github.appId) fail('github-app', 'GitHub App', `the key belongs to App ${info.id}, cloud.yaml says ${config.github.appId}`, 'put the right App id in cloud.yaml or the right key in github-app-key');
      else if (info.slug !== config.github.appSlug) warn('github-app', 'GitHub App', `slug ${info.slug}, cloud.yaml says ${config.github.appSlug}`, 'set github.app_slug in cloud.yaml (the install links use it)');
      else pass('github-app', 'GitHub App (JWT call to GET /app)', `${info.slug} (${info.id})`);
    });
  } else skip('github-app', 'GitHub App', 'no github-app-key to sign a JWT with');
  const secret = passwordMode ? null : await deps.readText(path.join(CREDENTIALS_DIR, 'github-client-secret'));
  if (passwordMode) skip('github-oauth', 'GitHub client id and secret', noApp);
  else if (secret) {
    await guard('github-oauth', 'GitHub client id and secret', async () => {
      const res = await deps.fetch(`${config.github.webUrl.replace(/\/+$/, '')}/login/oauth/access_token`, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ client_id: config.github.clientId, client_secret: secret.trim(), code: 'halugraph-doctor-probe' }),
        signal: AbortSignal.timeout(15_000),
      });
      const j = (await res.json().catch(() => ({}))) as { error?: string };
      if (j.error === 'bad_verification_code') pass('github-oauth', 'GitHub client id and secret are a pair');
      else if (j.error === 'incorrect_client_credentials') fail('github-oauth', 'GitHub client id and secret', 'GitHub does not accept them together', 'copy the client id from the App settings and generate a new client secret (github-client-secret)');
      else warn('github-oauth', 'GitHub client id and secret', `unexpected answer (${res.status} ${j.error ?? ''})`, 'check the App settings by hand');
    });
  }
  if (passwordMode) skip('github-callback', 'GitHub App callback URL', noApp);
  else skip('github-callback', 'GitHub App callback URL', `check by hand: the App's only callback URL is ${config.publicUrl}/_/auth/callback, "Expire user authorization tokens" on, webhook inactive`);

  // Docker
  const docker = deps.docker();
  if (!docker || !(await docker.ping())) {
    fail('docker', 'Docker Engine', 'Docker does not answer on /var/run/docker.sock', 'install / start Docker (systemctl status docker)');
  } else {
    await guard('docker', 'Docker Engine', async () => {
      const v = await docker.version();
      const info = await docker.info();
      const runc = v.Components?.find((c) => c.Name === 'runc')?.Version ?? '';
      facts.docker = { version: v.Version, api: v.ApiVersion, runc, cgroup: info.CgroupVersion, defaultRuntime: info.DefaultRuntime, liveRestore: info.LiveRestoreEnabled, memoryLimit: info.MemoryLimit, swapLimit: info.SwapLimit, pidsLimit: info.PidsLimit, cpuCfsQuota: info.CpuCfsQuota, securityOptions: info.SecurityOptions };
      if (!versionAtLeast(v.Version, '25.0.0') || !versionAtLeast(v.ApiVersion, '1.44')) fail('docker-version', 'Docker version', `Engine ${v.Version}, API ${v.ApiVersion}`, 'upgrade Docker to Engine ≥ 25 (API ≥ 1.44)');
      else pass('docker-version', 'Docker version', `Engine ${v.Version}, API ${v.ApiVersion}`);
      if (!runcVersionOk(runc)) fail('runc', 'runc', `runc ${runc || 'unknown'}`, 'upgrade runc to 1.2.8, 1.3.3, 1.4 or newer (the November 2025 container-escape fixes)');
      else pass('runc', 'runc', runc);
      const cg = ['MemoryLimit', 'SwapLimit', 'PidsLimit', 'CpuCfsQuota'].filter((k) => info[k] !== true);
      if (String(info.CgroupVersion) !== '2' || cg.length > 0) fail('cgroups', 'cgroup v2 controllers', `CgroupVersion ${String(info.CgroupVersion)}; missing: ${cg.join(', ') || 'none'}`, 'boot with cgroup v2 and the memory, pids, cpu and io controllers (systemd.unified_cgroup_hierarchy=1, cgroup_enable=memory swapaccount=1) — without them limits are silently ignored');
      else pass('cgroups', 'cgroup v2 controllers');
      const sec = Array.isArray(info.SecurityOptions) ? (info.SecurityOptions as string[]) : [];
      if (!sec.some((s) => s.includes('name=apparmor'))) fail('apparmor', 'AppArmor', 'Docker does not report AppArmor', 'enable AppArmor (the docker-default profile is required)');
      else pass('apparmor', 'AppArmor');
      const runtimes = (info.Runtimes ?? {}) as Record<string, unknown>;
      if (!(config.docker.runtime in runtimes)) fail('runtime', `runtime ${config.docker.runtime}`, `known runtimes: ${Object.keys(runtimes).join(', ')}`, `install ${config.docker.runtime} or set docker.runtime in cloud.yaml`);
      else pass('runtime', `runtime ${config.docker.runtime}`);
      if (/nvidia/i.test(String(info.DefaultRuntime))) warn('default-runtime', 'default runtime', `DefaultRuntime ${String(info.DefaultRuntime)}`, 'halugraph always names its runtime; other containers on this host get the GPU runtime by default');
      if (info.LiveRestoreEnabled !== true) warn('live-restore', 'live-restore', 'live-restore is off', 'set "live-restore": true in /etc/docker/daemon.json (a dockerd upgrade then keeps the workspaces)');
      else pass('live-restore', 'live-restore');
    });
  }

  // uid range
  await guard('uids', 'workspace uid range', async () => {
    // exactly the range wsd accepts: uid_base + 1 … uid_base + MAX_SEQ (and uid_base itself)
    const problems = uidRangeProblems(config.docker.uidBase, MAX_SEQ + 1, (await deps.readText('/etc/passwd')) ?? '', (await deps.readText('/etc/subuid')) ?? '');
    if (problems.length) fail('uids', 'workspace uid range', problems.join('; '), `choose a docker.uid_base whose ${(MAX_SEQ + 1).toLocaleString('en-US')} uids no account or subuid range uses`);
    else pass('uids', 'workspace uid range', `${config.docker.uidBase}…${config.docker.uidBase + MAX_SEQ}`);
  });

  // slice
  await guard('slice', `slice ${config.docker.slice}`, async () => {
    const r = await deps.runner.run('systemctl', ['show', '--property=LoadState,MemoryMax,TasksMax,CPUQuotaPerSecUSec', config.docker.slice]);
    facts.slice = r.stdout.trim();
    if (r.code !== 0 || !/^LoadState=loaded$/m.test(r.stdout)) fail('slice', `slice ${config.docker.slice}`, r.stdout.trim() || r.stderr.trim(), 'install deploy/ornio/systemd/halugraph-ws.slice and run systemctl daemon-reload');
    else if (/^MemoryMax=infinity$/m.test(r.stdout)) warn('slice', `slice ${config.docker.slice}`, 'MemoryMax is not set', 'set MemoryMax in halugraph-ws.slice (spec §13.4)');
    else pass('slice', `slice ${config.docker.slice}`);
  });

  // firewall: wsd's own check (its snapshot of the host addresses), on admin.sock
  let firewallAnswer: Awaited<ReturnType<DoctorDeps['firewallCheck']>> | null = null;
  await guard('firewall', 'workspace firewall', async () => {
    let r: { ok: boolean; missing: string[] };
    try {
      r = firewallAnswer = await deps.firewallCheck(config);
    } catch (e) {
      return fail('firewall', 'workspace firewall', (e as Error).message, 'start halugraph-wsd.service (it installs the rules and answers on /run/halugraph-wsd/admin.sock), and run doctor as root');
    }
    if (!r.ok) fail('firewall', 'workspace firewall', r.missing.join('; ') || 'incomplete', 'wsd could not (re)install these rules: check that nothing flushes iptables or holds the xtables lock (journalctl -u halugraph-wsd)');
    else pass('firewall', 'workspace firewall');
  });

  // (round 6) volume maintenance under way (wsd's ping on admin.sock): a reboot or poweroff would cut it short
  await guard('maintenance', 'volume maintenance', async () => {
    let p: Awaited<ReturnType<DoctorDeps['wsdPing']>>;
    try {
      p = await deps.wsdPing(config);
    } catch (e) {
      // (the firewall check, on the same socket, already fails with the fix)
      return skip('maintenance', 'volume maintenance', `wsd does not answer: ${(e as Error).message}`);
    }
    facts.wsd = { version: p.version, maintenance: p.maintenance ?? null, stopping: p.stopping === true };
    if (!p.maintenance) return warn('maintenance', 'volume maintenance', `wsd ${p.version || '(no version)'} does not report its volume maintenance`, 'this wsd predates the maintenance report: before a reboot or poweroff, look for a repair or shrink under way in journalctl -u halugraph-wsd');
    const rows = maintenanceSummary(p.maintenance);
    if (p.maintenance.length > 0) {
      return warn('maintenance', 'volume maintenance', `${p.stopping ? 'wsd is stopping and waits for: ' : ''}${rows}`, "do not reboot or power off the host now (systemd forces a shutdown after 30 min): it kills resize2fs too, and a shrink cut short corrupts the user's only copy; run doctor again until this passes (journalctl -u halugraph-wsd shows the progress)");
    }
    if (p.stopping) return warn('maintenance', 'volume maintenance', 'wsd is stopping (no volume maintenance to wait for)', 'wsd exits in a moment: start it again (systemctl start halugraph-wsd) unless it is being stopped on purpose; journalctl -u halugraph-wsd says why it stops');
    pass('maintenance', 'volume maintenance', 'none under way');
  });

  // (spec §13.4) firewall.extra_blocked_hosts: what wsd resolved, checked against HLG-FWD's own rules
  const blockedNames = config.firewall?.extraBlockedHosts ?? [];
  const BLOCKED_TITLE = 'blocked host names (firewall.extra_blocked_hosts)';
  if (blockedNames.length === 0) skip('blocked-hosts', BLOCKED_TITLE, 'firewall.extra_blocked_hosts unset');
  else if (firewallAnswer === null) skip('blocked-hosts', BLOCKED_TITLE, 'wsd does not answer (see the firewall check)');
  else {
    const answer: Awaited<ReturnType<DoctorDeps['firewallCheck']>> = firewallAnswer;
    await guard('blocked-hosts', BLOCKED_TITLE, async () => {
      const rows = answer.blockedHosts;
      // the listings, in order (iptables -C alone passes a drop below a RETURN, or a jump below the ESTABLISHED return)
      const listing = async (chain: string) => {
        const r = await deps.runner.run('iptables', ['-w', '5', '-S', chain], { timeoutMs: 30_000 });
        return r.code === 0 ? listedRules(chain, r.stdout) : null;
      };
      const hostsRules = await listing('HLG-HOSTS');
      const fwdRules = await listing('HLG-FWD');
      // doctor's own lookup, as wsd asks (the host's resolver and docker.dns), sanitized as wsd does
      const ownLookup = new Map<string, string[]>();
      if (deps.lookupBlockedHost) {
        const answers = await Promise.all(blockedNames.map((n) => deps.lookupBlockedHost!(config, n).catch((): LookupAnswer => ({ kind: 'failed', error: 'the lookup threw' }))));
        blockedNames.forEach((n, i) => {
          const a = answers[i];
          if (a.kind === 'ok') ownLookup.set(n, sanitizeResolved(a.addresses, config.docker.subnetPool, config.docker.dns).kept.slice(0, MAX_ADDRESSES_PER_HOST));
        });
      }
      facts.blockedHosts = rows ?? null;
      if (ownLookup.size > 0) facts.blockedHostsLookup = Object.fromEntries(ownLookup);
      const v = blockedHostsFinding({ names: blockedNames, rows, hostsRules, fwdRules, ownLookup, now: deps.now() });
      if (v.status === 'fail') fail('blocked-hosts', BLOCKED_TITLE, v.detail, v.fix!);
      else if (v.status === 'warn') warn('blocked-hosts', BLOCKED_TITLE, v.detail, v.fix!);
      else pass('blocked-hosts', BLOCKED_TITLE, v.detail);
    });
  }

  // (spec §13.4 Network speed) the bandwidth caps: what the configured caps need of this host, then every running
  // workspace's bridge — and while its container runs, the container's eth0 inside its namespace — against its caps
  const docker0 = deps.docker();
  let workspaceNets: { user: number; subnet: string; target: ShapingTarget }[] | null = null;
  if (docker0) {
    try {
      workspaceNets = (await docker0.listNetworks(LABEL_WORKSPACE)).map((n) => shapingTargetOf(n)).filter((x): x is NonNullable<typeof x> => x !== null);
    } catch {
      workspaceNets = null;
    }
  }
  // a cap counts from cloud.yaml's limits, any ACL override or a running workspace's labels (never limits_max)
  const netNeeded = netCapsNeeded({ limits: config.limits, aclEntries: aclEntriesNow(), networks: workspaceNets?.map((n) => n.target) ?? null });
  const MODULES_TITLE = 'kernel modules for the network limits';
  const LIMITS_TITLE = 'network limits of the running workspaces';
  if (!netNeeded.down && !netNeeded.up) {
    const none = 'no network limits configured (limits.net_down_mbit / net_up_mbit unset, no ACL override, no capped workspace running)';
    skip('net-modules', MODULES_TITLE, none);
    skip('net-limits', LIMITS_TITLE, none);
  } else {
    await guard('net-modules', MODULES_TITLE, async () => {
      const run = (file: string, args: string[]) => deps.runner.run(file, args, { timeoutMs: 10_000 });
      const why = (r: CommandResult) => (r.stderr || r.stdout).trim() || `exit ${r.code}`;
      // every problem is collected into this one finding
      const problems: { detail: string; fix: string }[] = [];
      const tc = await run('tc', ['-V']);
      if (tc.code !== 0) problems.push({ detail: `tc does not run (${why(tc)})`, fix: 'apt-get install iproute2 — wsd shapes every workspace with tc' });
      const missing: string[] = [];
      for (const m of NET_MODULES) if ((await run('modprobe', ['-n', '-q', m])).code !== 0) missing.push(m);
      if (missing.length > 0) {
        problems.push({
          detail: `missing: ${missing.join(', ')} (modprobe -n)`,
          fix: "install the kernel's modules (Ubuntu: linux-modules-extra-$(uname -r); a Jetson / tegra kernel needs CONFIG_NET_SCH_HTB, CONFIG_NET_SCH_FQ_CODEL and CONFIG_NET_CLS_U32) — without them every workspace start with a network limit fails",
        });
      }
      // the uplink cap: the host's tc inside each workspace container's namespace (nsenter), runc, and two host settings
      // that would let a workspace's traffic past it without touching its tree (source routing, a loopback DNS server)
      let nsenter: string | null = null;
      let sourceRoute: string | null = null;
      if (netNeeded.up) {
        const ns = await run('nsenter', ['--version']);
        if (ns.code === 0) nsenter = ns.stdout.trim() || 'nsenter';
        else problems.push({ detail: `nsenter does not run (${why(ns)})`, fix: "apt-get install util-linux — wsd caps each workspace's uplink inside its container's network namespace (nsenter --net)" });
        if (config.docker.runtime !== 'runc') problems.push({ detail: `an uplink cap with docker.runtime: ${config.docker.runtime}`, fix: UPLINK_RUNC_FIX });
        sourceRoute = (await deps.readText(SOURCE_ROUTE_FILE))?.trim() || null;
        if (sourceRoute !== '0') {
          problems.push({
            detail: `net.ipv4.conf.all.accept_source_route is ${sourceRoute ?? 'unreadable'}, not 0`,
            fix: "sysctl -w net.ipv4.conf.all.accept_source_route=0 and remove what sets it (/etc/sysctl.d): with source routing a workspace could send through the bridge's address, past its uplink limit",
          });
        }
        const loopback = (config.docker.dns ?? []).filter((a) => a.startsWith('127.'));
        if (loopback.length > 0) {
          problems.push({
            detail: `docker.dns ${loopback.join(', ')} is on this host's loopback`,
            fix: "use DNS servers off the host's loopback (ornio: 1.1.1.1, 9.9.9.9): Docker's resolver reaches a loopback server from the host's namespace, so DNS would leave past the uplink limit",
          });
        }
      }
      facts.netModules = { tc: tc.code === 0 ? tc.stdout.trim() || 'ok' : null, missing, nsenter, needed: netNeeded, sourceRoute };
      if (problems.length > 0) fail('net-modules', MODULES_TITLE, problems.map((p) => p.detail).join('; '), [...new Set(problems.map((p) => p.fix))].join('; '));
      else pass('net-modules', MODULES_TITLE, `${NET_MODULES.join(', ')}${netNeeded.up ? `; ${nsenter}` : ''}`);
    });
    await guard('net-limits', LIMITS_TITLE, async () => {
      if (!docker0 || workspaceNets === null) return skip('net-limits', LIMITS_TITLE, 'Docker does not answer (see the Docker check)');
      const shaper = createShaper({ runner: deps.runner, ...(deps.netnsIdentity ? { netnsIdentity: deps.netnsIdentity } : {}) });
      const entries = aclEntriesNow();
      /** Off its caps: a failure. */
      const bad: string[] = [];
      /** An uplink not in place yet within 30 s of its container's start: a warning. */
      const young: string[] = [];
      /** (G7) started before a cap cloud.yaml sets, or at another rate: a warning. */
      const before: string[] = [];
      const good: string[] = [];
      const rows: { seq: number; downMbit: number | null; upMbit: number | null; uplink: 'checked' | 'not running' | 'not inspected' | null }[] = [];
      for (const n of workspaceNets) {
        const t = n.target;
        // (G7) per direction cloud.yaml caps: a network without its label started before the cap (an ACL override can
        // change a cap, never remove one); with no ACL override of it, a label at another rate is from before a change
        const missing: string[] = [];
        for (const d of [
          { dir: 'downlink', cap: config.limits?.netDownMbit, label: t.downMbit, key: 'netDownMbit' },
          { dir: 'uplink', cap: config.limits?.netUpMbit, label: t.upMbit, key: 'netUpMbit' },
        ] as const) {
          if (d.cap === undefined) continue;
          if (d.label === undefined) missing.push(d.dir);
          else if (d.label !== d.cap && entries !== null && !entries.some((e) => e[d.key] !== undefined)) before.push(`workspace ${t.seq} runs at ${d.dir} ${d.label} Mbit/s, cloud.yaml says ${d.cap} (started before the change)`);
        }
        if (missing.length > 0) before.push(`workspace ${t.seq} runs without its ${missing.join(' and ')} limit${missing.length > 1 ? 's' : ''} (started before ${missing.length > 1 ? 'they were' : 'it was'} configured)`);
        if (!isCapped(t)) {
          rows.push({ seq: t.seq, downMbit: null, upMbit: null, uplink: null });
          continue;
        }
        const down = await shaper.checkDown(t).catch((e: unknown) => [`${t.bridge}: the check failed: ${(e as Error).message}`]);
        bad.push(...down);
        // the uplink only while the container runs: Docker's inspect, fresh (its SandboxKey), then the proof and the tree
        let uplink: 'checked' | 'not running' | 'not inspected' | null = null;
        let suffix = '';
        let up: string[] = [];
        if (t.upMbit !== undefined) {
          const name = workspaceContainerName(t.seq);
          let c: ContainerInspect | null = null;
          try {
            c = await docker0.inspectContainer(name);
            uplink = c?.State?.Running === true ? 'checked' : 'not running';
          } catch (e) {
            uplink = 'not inspected';
            suffix = ` (uplink not checked: Docker: ${(e as Error).message})`;
          }
          if (uplink === 'not running') suffix = ` (uplink not checked: ${name} is not running)`;
          if (uplink === 'checked' && c) {
            const u = uplinkNetnsOf(c, { seq: t.seq, user: n.user, subnet: n.subnet });
            up = u.ok ? await shaper.checkUp(t, u.ns).catch((e: unknown) => [`${UPLINK_DEV} of ${name} (uplink): the check failed: ${(e as Error).message}`]) : [u.problem];
            if (up.length > 0) {
              // (OPS-13) a start installs its uplink after the container started, before it answers: not yet a failure
              const age = deps.now() - Date.parse(c.State.StartedAt ?? '');
              if (age < UPLINK_YOUNG_MS) young.push(`workspace ${t.seq} started ${ageText(age)} ago and its uplink is not in place yet (${up.join('; ')}) — wsd installs it before the start answers; run doctor again in a minute`);
              else bad.push(...up);
            }
          }
        }
        rows.push({ seq: t.seq, downMbit: t.downMbit ?? null, upMbit: t.upMbit ?? null, uplink });
        if (down.length === 0 && up.length === 0) good.push(capsText(t) + suffix);
      }
      facts.netLimits = rows;
      if (bad.length > 0) {
        fail(
          'net-limits',
          LIMITS_TITLE,
          [...bad, ...young, ...before].join('; '),
          `wsd reinstalls drifted limits within 60 s and stops a workspace whose limits it cannot install (journalctl -u halugraph-wsd: cloud-net-limits-missing); tc -s qdisc show dev hlg<n> shows a downlink, sudo nsenter --net="$(sudo docker inspect -f '{{.NetworkSettings.SandboxKey}}' hlg-ws-<n>)" tc -s qdisc show dev eth0 its uplink; run doctor as root (the uplink is read inside the container's network namespace)`,
        );
      } else if (young.length > 0 || before.length > 0) {
        const fixes = [
          ...(young.length > 0 ? ['run doctor again in a minute: wsd installs the uplink before a start answers, and stops a workspace whose limits it cannot install (journalctl -u halugraph-wsd: cloud-net-limits-missing)'] : []),
          ...(before.length > 0 ? ['restart it (Restart workspace in the UI, or halugraph-cloud workspaces stop <login>): limits apply at the next start'] : []),
        ];
        warn('net-limits', LIMITS_TITLE, [...young, ...before, ...good].join('; '), fixes.join('; '));
      } else pass('net-limits', LIMITS_TITLE, good.length > 0 ? good.join('; ') : workspaceNets.length > 0 ? 'no capped workspace running' : 'no workspace running');
    });
  }

  // store
  await guard('store', 'store', async () => {
    const allocated = await deps.allocatedBytes(config);
    const s = await deps.statfs(config.store.images);
    const free = s.bavail * s.bsize;
    const budget = config.store.budgetGb * GIB * (config.store.preallocate ? 1 : config.store.overcommit);
    facts.store = { allocatedBytes: allocated, budgetBytes: budget, hostFreeBytes: free };
    if (allocated > budget) fail('store', 'store allocation', `${(allocated / GIB).toFixed(1)} GB allocated, budget ${(budget / GIB).toFixed(0)} GB`, 'raise store.budget_gb or retire volumes');
    else pass('store', 'store allocation', `${(allocated / GIB).toFixed(1)} of ${(budget / GIB).toFixed(0)} GB`);
    if (free < config.store.hostMinFreeGb * GIB) warn('host-disk', "host's free disk", `${(free / GIB).toFixed(1)} GB free`, `free space on ${config.store.images} (below store.host_min_free_gb the gateway starts nothing)`);
    else pass('host-disk', "host's free disk", `${(free / GIB).toFixed(0)} GB free`);
  });

  // the mount folder and its parent: root 0700, so no host account traverses into a mounted home
  await guard('mounts', 'mount folder', async () => {
    const bad: string[] = [];
    const dirs: string[] = [];
    for (const dir of [path.dirname(config.store.mounts), config.store.mounts]) {
      const info = await deps.fileInfo(dir);
      const problem = !info
        ? `${dir} is missing`
        : info.isSymlink
          ? `${dir} is a symbolic link`
          : info.isDir === false || info.isFile
            ? `${dir} is not a directory`
            : info.uid !== 0 || (info.mode & 0o077) !== 0
              ? `${dir}: uid ${info.uid}, mode ${(info.mode & 0o777).toString(8)}`
              : null;
      if (problem) {
        bad.push(problem);
        dirs.push(dir);
      }
    }
    if (bad.length) fail('mounts', 'mount folder', bad.join('; '), `chown root:root ${dirs.join(' ')} && chmod 0700 ${dirs.join(' ')} (a missing or linked one: install -d -m 0700 -o root -g root, spec §13.5)`);
    else pass('mounts', 'mount folder', `${config.store.mounts} root 0700`);
  });
  // a nightly updatedb (plocate / mlocate) runs as root: it must not walk the users' volumes
  await guard('updatedb', 'updatedb', async () => {
    const conf = await deps.readText('/etc/updatedb.conf');
    if (conf === null) return pass('updatedb', 'updatedb', 'no /etc/updatedb.conf (no locate database)');
    if (!prunePathsCover(conf, config.store.mounts)) warn('updatedb', 'updatedb', `PRUNEPATHS in /etc/updatedb.conf does not hold ${config.store.mounts}`, `add ${config.store.mounts} to PRUNEPATHS in /etc/updatedb.conf (deploy/ornio/README.md step 3)`);
    else pass('updatedb', 'updatedb', `PRUNEPATHS holds ${config.store.mounts}`);
  });

  // (spec §13.13) data_dir/sites: the gateway's folder, its index and blocks (read safely, never printed), free space
  if (!pub) skip('sites-dir', 'published sites folder', PUBLISH_OFF);
  else {
    await guard('sites-dir', `published sites ${sitesDir}`, async () => {
      const s = await inspectSites();
      const fails: string[] = [];
      const warns: string[] = [];
      const fixes = new Set<string>();
      const FIX_FILES = 'restore index.json / blocks.json from a copy, or rebuild index.json from the snapshots: sudo halugraph-cloud sites rebuild-index (a dry run), then with --apply — it never touches blocks.json (spec §13.13 Damaged storage)';
      const mode = (i: FileInfo) => (i.mode & 0o777).toString(8).padStart(4, '0');
      const dataInfo = await deps.fileInfo(config.dataDir);
      if (!s.dir) {
        warns.push(`${sitesDir} is not made yet: the gateway makes it when it starts with publishing on`);
        fixes.add('restart halugraph-gateway.service (journalctl -u halugraph-gateway says why it did not make it)');
      } else if (s.dir.isSymlink) {
        fails.push(`${sitesDir} is a symbolic link`);
        fixes.add(`move it away and restart halugraph-gateway.service: the gateway makes ${sitesDir} itself (halugraph, 0700)`);
      } else if (s.dir.isFile || s.dir.isDir === false) {
        fails.push(`${sitesDir} is not a folder`);
        fixes.add(`move it away and restart halugraph-gateway.service: the gateway makes ${sitesDir} itself (halugraph, 0700)`);
      } else {
        if (dataInfo && s.dir.uid !== dataInfo.uid) fails.push(`${sitesDir} is owned by uid ${s.dir.uid}, data_dir by uid ${dataInfo.uid}`);
        if ((s.dir.mode & 0o777) !== 0o700) fails.push(`${sitesDir}: mode ${mode(s.dir)}`);
        if (fails.length > 0) fixes.add(`chown halugraph:halugraph ${sitesDir} && chmod 0700 ${sitesDir}`);
        const fileProblem = (name: string, r: GatewayFileRead & { ok: false }) =>
          ({ missing: `${name} is missing`, link: `${name} is a symbolic link (not followed)`, 'not-regular': `${name} is not a regular file (not opened)`, 'too-large': `${name} is larger than 64 MiB (not read)`, unreadable: `${name} cannot be read` })[r.problem];
        if (s.index.ok) {
          if (s.summary && !s.summary.ok) fails.push(`${sitesDir}/index.json is not a valid site index (${s.summary.problem})`);
        } else if (s.index.problem === 'missing') {
          const n = s.snapshots?.length ?? 0;
          if (n > 0) fails.push(`${sitesDir}/index.json is missing while v/ holds ${n} snapshot${n === 1 ? '' : 's'}: nothing is served until it is repaired, and nothing is deleted`);
        } else fails.push(fileProblem(`${sitesDir}/index.json`, s.index));
        if (s.blocks.ok) {
          const problem = sitesBlocksProblem(s.blocks.text);
          if (problem) fails.push(`${sitesDir}/blocks.json is not a valid blocks file (${problem})`);
        } else if (s.blocks.problem !== 'missing') fails.push(fileProblem(`${sitesDir}/blocks.json`, s.blocks));
        if (fails.some((f) => /index\.json|blocks\.json/.test(f))) fixes.add(FIX_FILES);
        // (featured, spec §13.16) featured.json: damage stops no site — the apex redirects, the pin routes answer 503
        const featuredProblem = s.featured.ok ? featuredTextProblem(s.featured.text) : null;
        if (featuredProblem !== null) fails.push(`${sitesDir}/${featuredProblem}`);
        else if (!s.featured.ok && s.featured.problem !== 'missing') fails.push(fileProblem(`${sitesDir}/featured.json`, s.featured));
        if (fails.some((f) => /featured\.json/.test(f))) fixes.add(`restore featured.json, or delete it (every pin is lost): ${sitesDir}/featured.json, halugraph 0600 — meanwhile the sites are served and the apex redirects (spec §13.16)`);
      }
      // free space and inodes where the snapshots go (the disk gate refuses a publish below them)
      const fsInfo = await deps.statfs(config.dataDir);
      const free = fsInfo.bavail * fsInfo.bsize;
      const inodesNeeded = 2 * pub.maxSiteFiles + 10_000;
      if (free < config.store.hostMinFreeGb * GIB) {
        warns.push(`${(free / GIB).toFixed(1)} GB free on ${config.dataDir} (store.host_min_free_gb is ${config.store.hostMinFreeGb})`);
        fixes.add(`free disk on ${config.dataDir}: below it every publish answers 507 sites-full`);
      }
      if (fsInfo.ffree !== undefined && fsInfo.ffree < inodesNeeded) {
        warns.push(`${fsInfo.ffree} free inodes on ${config.dataDir} (a publish needs ${inodesNeeded})`);
        fixes.add(`free inodes on ${config.dataDir} (df -i): below it every publish answers 507 sites-full`);
      }
      const summary = s.summary?.ok ? s.summary : null;
      facts.publish = {
        domain: pub.domain,
        access: pub.access,
        users: summary?.users ?? null,
        sites: summary?.sites ?? null,
        bytes: summary?.bytes ?? null,
        quarantinedBytes: s.quarantinedBytes,
        dataDirFreeBytes: free,
        dataDirFreeInodes: fsInfo.ffree ?? null,
        featured: s.featuredPins,
      };
      const title = `published sites ${sitesDir}`;
      const fix = [...fixes].join('; ');
      if (fails.length) return fail('sites-dir', title, [...fails, ...warns].join('; '), fix);
      if (warns.length) return warn('sites-dir', title, warns.join('; '), fix);
      const n = summary?.sites ?? 0;
      pass('sites-dir', title, `${n} site${n === 1 ? '' : 's'}, ${((summary?.bytes ?? 0) / MIB).toFixed(1)} MB; ${(free / GIB).toFixed(0)} GB${fsInfo.ffree !== undefined ? ` and ${fsInfo.ffree} inodes` : ''} free`);
    });
  }

  // memory
  await guard('memory', 'memory', async () => {
    const m = parseMeminfo((await deps.readText('/proc/meminfo')) ?? '');
    if (!m) return skip('memory', 'memory', '/proc/meminfo is unreadable');
    const committed = config.capacity.maxCommittedMemoryGb * GIB;
    facts.memory = { ...m, committedLimitBytes: committed };
    if (committed > m.memTotal * 1.5) warn('memory', 'memory', `capacity.max_committed_memory_gb ${config.capacity.maxCommittedMemoryGb} vs ${(m.memTotal / GIB).toFixed(0)} GB RAM`, 'lower capacity.max_committed_memory_gb');
    else if (m.memAvailable < config.capacity.minMemAvailableGb * GIB) warn('memory', 'memory', `${(m.memAvailable / GIB).toFixed(1)} GB available`, 'free memory: below capacity.min_mem_available_gb no workspace starts');
    else pass('memory', 'memory', `${(m.memAvailable / GIB).toFixed(1)} of ${(m.memTotal / GIB).toFixed(0)} GB available`);
  });

  // TLS
  const publicHost = new URL(config.publicUrl).hostname;
  // previews in the public host's own zone (preview_same_site) share its one certificate: one check with both names
  const tlsChecks: (readonly [string, string, readonly string[]])[] =
    config.previewDomain === publicHost
      ? [['tls-public', publicHost, [publicHost, `*.${publicHost}`]]]
      : [
          ['tls-public', publicHost, [publicHost]],
          ['tls-preview', config.previewDomain, [config.previewDomain, `*.${config.previewDomain}`]],
        ];
  // (spec §13.13) the publish vhost's Origin CA certificate: the domain and its one wildcard level
  if (pub) tlsChecks.push(['tls-publish', pub.domain, [pub.domain, `*.${pub.domain}`]]);
  else skip('tls-publish', 'certificate for the publish domain', PUBLISH_OFF);
  for (const [id, host, names] of tlsChecks) {
    const file = path.join(TLS_DIR, `origin-${host}.pem`);
    await guard(id, `certificate ${file}`, async () => {
      const pem = await deps.readText(file);
      if (!pem) return fail(id, `certificate for ${host}`, `${file} is missing`, 'install the Cloudflare Origin CA certificate (deploy/ornio/README.md)');
      const cert = new X509Certificate(pem);
      const san = (cert.subjectAltName ?? '').split(',').map((s) => s.trim().replace(/^DNS:/, ''));
      const missing = names.filter((n) => !san.includes(n));
      const daysLeft = (Date.parse(cert.validTo) - deps.now()) / 86_400_000;
      if (missing.length) fail(id, `certificate for ${host}`, `does not name ${missing.join(', ')}`, 'issue an Origin CA certificate for exactly these names');
      else if (daysLeft < 0) fail(id, `certificate for ${host}`, `expired ${cert.validTo}`, 'renew the Origin CA certificate');
      else if (daysLeft < 30) warn(id, `certificate for ${host}`, `expires ${cert.validTo}`, 'renew the Origin CA certificate soon');
      else pass(id, `certificate for ${host}`, `valid until ${cert.validTo}`);
    });
  }
  await guard('aop', 'Authenticated Origin Pulls', async () => {
    const r = await deps.tlsWithoutClientCert(publicHost);
    if (r === 'answered') fail('aop', 'Authenticated Origin Pulls', 'Apache answered a request without the origin-pull client certificate', 'SSLVerifyClient require + SSLCACertificateFile (your own origin-pull CA) in the vhost (spec §13.9), or the demo variant deploy/ornio/apache/halugraph-cf-ranges.conf');
    else if (r === 'forbidden') pass('aop', "origin check: Cloudflare's address ranges", "only Cloudflare's address ranges reach the vhost: a request from elsewhere gets Apache's 403 (the demo variant deploy/ornio/apache/halugraph-cf-ranges.conf; Authenticated Origin Pulls are stricter)");
    else if (r === 'unreachable') warn('aop', 'Authenticated Origin Pulls', 'nothing listens on 127.0.0.1:443', 'start Apache with the halugraph vhosts');
    else pass('aop', 'a handshake without the client certificate fails');
  });
  // (spec §13.13) the publish vhost: the same origin check, and its own certificate (not the default-ssl catch-all's)
  if (!pub) skip('aop-publish', 'origin check of the publish vhost', PUBLISH_OFF);
  else {
    const title = `origin check of ${pub.domain}`;
    await guard('aop-publish', title, async () => {
      const pemFile = path.join(TLS_DIR, `origin-${pub.domain}.pem`);
      const FIX_ENABLE = `install and enable the publish vhost: a2ensite halugraph-publish (deploy/ornio/README.md "Publishing on a running install"); apache2ctl -S shows which vhost answers ${pub.domain}`;
      const r = await (deps.tlsPeer ? deps.tlsPeer(pub.domain) : deps.tlsWithoutClientCert(pub.domain).then((answer): TlsPeerAnswer => ({ answer, fingerprint256: null })));
      if (r.answer === 'unreachable') return warn('aop-publish', title, 'nothing listens on 127.0.0.1:443', 'start Apache with the halugraph vhosts');
      const pem = await deps.readText(pemFile);
      const expected = pem ? new X509Certificate(pem).fingerprint256 : null;
      // which vhost answers comes first: a catch-all (default-ssl) that answers has no origin check either, but the fix
      // is to enable the publish vhost, not to add SSLVerifyClient to it
      if (expected !== null && r.fingerprint256 !== null && r.fingerprint256 !== expected) {
        return fail('aop-publish', title, `the certificate presented for ${pub.domain} is not origin-${pub.domain}.pem: another vhost answers it (the default-ssl catch-all?)`, FIX_ENABLE);
      }
      if (r.answer === 'answered') {
        return fail('aop-publish', title, `Apache answered a request to ${pub.domain} without the origin-pull client certificate`, 'SSLVerifyClient require + SSLCACertificateFile (your own origin-pull CA) in halugraph-publish.conf (spec §13.13), or the demo variant deploy/ornio/apache/halugraph-publish-cf-ranges.conf');
      }
      if (expected === null) return fail('aop-publish', title, `cannot tell which certificate answered: ${pemFile} is missing (see tls-publish)`, 'install the Cloudflare Origin CA certificate (deploy/ornio/README.md)');
      if (r.fingerprint256 === null) return warn('aop-publish', title, 'the handshake ended before a certificate was presented: cannot tell whether the publish vhost answers', FIX_ENABLE);
      if (r.answer === 'forbidden') {
        return pass('aop-publish', title, "only Cloudflare's address ranges reach the publish vhost: a request from elsewhere gets Apache's 403 (deploy/ornio/apache/halugraph-publish-cf-ranges.conf), with the publish vhost's certificate");
      }
      pass('aop-publish', title, "a handshake without the client certificate fails, with the publish vhost's certificate");
    });
  }

  // (spec §13.14) the release's editor screenshot: <app>/og/ as release.sh step 4b left it
  const app = deps.appRoot ?? appRoot();
  const readBytes = deps.readBytes ?? readBytesNoFollow;
  /** This release's picture, when og-file found one the gateway serves (e2e-public / e2e-og use it). */
  let picture: { hash: string; bytes: number } | null = null;
  const og: Record<string, unknown> = {};
  await guard('og-file', 'the editor screenshot (og/)', async () => {
    // (brands, spec §13.18) a branded site shows its pack's picture, never the release's
    if (config.brandDir !== undefined) {
      const own = packNow()?.og ?? null;
      if (own) picture = { hash: own.x1.hash, bytes: own.x1.bytes.length };
      return skip('og-file', 'the editor screenshot (og/)', own ? 'the brand pack has its own picture' : 'a site with a brand never shows the release\'s picture, and its pack has none');
    }
    const dir = path.join(app, 'og');
    const fixOg = `take it again: sudo sh /opt/halugraph/current/deploy/ornio/release.sh --og ${config.version}`;
    const fails: string[] = [];
    const warns: { detail: string; fix: string }[] = [];
    const mode = (i: FileInfo) => (i.mode & 0o777).toString(8).padStart(4, '0');
    // owner and modes: the gateway (user halugraph) reads root's files through the "others" bits
    const appInfo = await deps.fileInfo(app);
    if (appInfo && (appInfo.mode & 0o001) === 0) fails.push(`${app}: mode ${mode(appInfo)} (others cannot enter it)`);
    const dirInfo = await deps.fileInfo(dir);
    if (dirInfo) {
      if (dirInfo.isSymlink || dirInfo.isFile || dirInfo.isDir === false) fails.push(`${dir} is not a directory`);
      else if (dirInfo.uid !== 0 || (dirInfo.mode & 0o022) !== 0 || (dirInfo.mode & 0o001) === 0) fails.push(`${dir}: uid ${dirInfo.uid}, mode ${mode(dirInfo)}`);
      for (const name of ['editor.png', 'editor@2x.png', 'shot.json', 'source']) {
        const file = path.join(dir, name);
        const info = await deps.fileInfo(file);
        if (!info) continue;
        if (info.isSymlink || !info.isFile) fails.push(`${file} is not a regular file`);
        else if (info.uid !== 0 || (info.mode & 0o022) !== 0 || (info.mode & 0o004) === 0) fails.push(`${file}: uid ${info.uid}, mode ${mode(info)}`);
      }
    }
    // the picture, as the gateway accepts it (spec §13.14 Source: a regular file, sniffAsset's PNG of the exact size)
    const sized = async (file: string, [w, h]: readonly [number, number], max: number): Promise<{ bytes: Uint8Array } | { problem: string } | null> => {
      const b = await readBytes(file, max + 1);
      if (!b) return null;
      const s = sniffAsset({ head: b.subarray(0, SNIFF_HEAD_BYTES), size: b.length, name: path.basename(file) });
      if (b.length > max) return { problem: `${path.basename(file)} has more than ${max} bytes` };
      if (s.mime !== 'image/png' || s.width !== w || s.height !== h) return { problem: `${path.basename(file)} is ${s.mime === 'image/png' ? `a ${s.width} × ${s.height} PNG` : s.mime}, not a ${w} × ${h} PNG` };
      return { bytes: b };
    };
    const sourceText = await deps.readText(path.join(dir, 'source'));
    const source = sourceText === null ? null : (sourceText.split('\n')[0] ?? '').trim();
    og.source = source ?? 'missing';
    const one = await sized(path.join(dir, 'editor.png'), OG_SIZES.x1, OG_MAX_BYTES.x1);
    const noPicture = (why: string) => warns.push({ detail: `link previews and the landing page have no picture (${why})`, fix: fixOg });
    if (!dirInfo) noPicture(`no ${dir}`);
    else if (source === 'none') noPicture('og/source: none — the screenshot failed and no earlier release had one');
    else if (one === null) noPicture(`no ${path.join(dir, 'editor.png')}`);
    else if ('problem' in one) noPicture(`the gateway refuses it: ${one.problem}`);
    else {
      picture = { hash: createHash('sha256').update(one.bytes).digest('hex').slice(0, 16), bytes: one.bytes.length };
      og.bytes = one.bytes.length;
      const previous = source?.startsWith('previous ') ? source.slice('previous '.length) : null;
      if (previous) warns.push({ detail: `the screenshot is ${previous}'s: this release's screenshot step failed`, fix: fixOg });
      else if (source !== 'shot') warns.push({ detail: `og/source says ${JSON.stringify(source ?? 'nothing')} (release.sh writes shot, previous <name> or none)`, fix: fixOg });
      if (one.bytes.length > OG_WARN_BYTES) warns.push({ detail: `the picture is ${one.bytes.length} bytes: WhatsApp shows no picture above about 300 KB`, fix: 'nothing to do unless WhatsApp previews matter (spec §13.14 "Not in this version": JPEG pictures)' });
      const two = await sized(path.join(dir, 'editor@2x.png'), OG_SIZES.x2, OG_MAX_BYTES.x2);
      if (two === null) warns.push({ detail: 'no editor@2x.png: high-density screens get the 1× picture', fix: fixOg });
      else if ('problem' in two) warns.push({ detail: `the gateway skips the 2× picture: ${two.problem}`, fix: fixOg });
      else og.bytes2x = two.bytes.length;
    }
    // the fonts the shot used (og/shot.json, best effort)
    try {
      const fonts = (JSON.parse((await deps.readText(path.join(dir, 'shot.json'))) ?? 'null') as { fonts?: unknown } | null)?.fonts;
      if (Array.isArray(fonts)) og.fonts = fonts.slice(0, 10);
    } catch {
      // not JSON: no fonts
    }
    facts.og = og;
    const title = `the editor screenshot ${dir}`;
    if (fails.length) return fail('og-file', title, fails.join('; '), `chown -R root:root ${dir} && chmod 0755 ${app} ${dir} && chmod 0644 ${dir}/* (the gateway reads it as another user; release.sh installs it so)`);
    if (warns.length) return warn('og-file', title, warns.map((w) => w.detail).join('; '), [...new Set(warns.map((w) => w.fix))].join('; '));
    const fontNames = Array.isArray(og.fonts) ? (og.fonts as { family?: unknown }[]).map((f) => String(f?.family ?? f)).join(', ') : '';
    pass('og-file', title, `shot, ${og.bytes} bytes, 2× ${og.bytes2x} bytes${fontNames ? `, fonts ${fontNames}` : ''}`);
  });

  // end to end through Cloudflare
  await guard('e2e-health', 'end to end: /_/health', async () => {
    const res = await deps.fetch(`${config.publicUrl}/_/health`, { signal: AbortSignal.timeout(15_000) });
    const j = (await res.json().catch(() => null)) as { ok?: boolean; version?: string } | null;
    const ray = res.headers.get('cf-ray');
    facts.health = { status: res.status, version: j?.version, cfRay: ray, cache: res.headers.get('cf-cache-status') };
    if (res.status !== 200 || j?.ok !== true) fail('e2e-health', 'end to end: /_/health', `HTTP ${res.status}`, 'start the gateway (halugraph-gateway.socket / .service) and check Apache');
    else if (j.version !== config.version) warn('e2e-health', 'end to end: /_/health', `the gateway runs ${j.version}, this is ${config.version}`, 'restart halugraph-gateway.service after a release');
    else if (!ray) warn('e2e-health', 'end to end: /_/health', 'no cf-ray header: the request did not pass Cloudflare', 'proxy the DNS record through Cloudflare (orange cloud)');
    else pass('e2e-health', 'end to end: /_/health through Cloudflare');
    if (/HIT/i.test(res.headers.get('cf-cache-status') ?? '')) fail('e2e-cache', 'Cloudflare cache', 'a no-store answer came from the cache', 'add the Cache Rule "bypass cache" except /_/ui/* and /_/dash/* (spec §13.9)');
    else pass('e2e-cache', 'Cloudflare does not cache gateway answers');
  });
  await guard('e2e-preview', 'end to end: a preview host', async () => {
    const id = Array.from(randomBytes(16), (b) => 'abcdefghijklmnopqrstuvwxyz234567'[b % 32]).join('');
    const host = `https://${id}.${config.previewDomain}`;
    const fixRoute = `a proxied wildcard record *.${config.previewDomain} and the preview vhost (spec §13.7)`;
    // previews open for their owner only: signed out, the gateway's "open this preview from halugraph" page (401)
    const res = await deps.fetch(`${host}/`, { redirect: 'manual', signal: AbortSignal.timeout(15_000) });
    await res.body?.cancel().catch(() => undefined);
    if (res.status !== 401 && res.status !== 404) return fail('e2e-preview', 'end to end: a preview host', `HTTP ${res.status}`, fixRoute);
    // (spec §13.14) its robots.txt: the gateway's Disallow: / + Disallow: /* for every id (evaluated: Cloudflare's
    // managed robots.txt may put its Allow: / in front, which /* outranks)
    const robots = await deps.fetch(`${host}/robots.txt`, { redirect: 'manual', signal: AbortSignal.timeout(15_000) });
    const text = await robots.text().catch(() => '');
    if (robots.status !== 200) return fail('e2e-preview', 'end to end: a preview host', `robots.txt: HTTP ${robots.status}`, fixRoute);
    if (robotsVerdict(text, '*', '/') !== 'disallow') {
      return fail('e2e-preview', 'end to end: a preview host', "the preview host's robots.txt allows / to crawlers", `the gateway's own answer (Disallow: /*) wins over Cloudflare's managed robots.txt: restart halugraph-gateway.service if it runs an older release, else find the rule in front of it that replaces or extends robots.txt on ${config.previewDomain} (a Cloudflare Transform Rule, Snippet or Worker, an Apache rule) and remove it (spec §13.14 Preview hosts)`);
    }
    pass('e2e-preview', `a random preview host reaches the gateway (${res.status}), and its robots.txt disallows everything`);
  });

  // (spec §13.14) the public pages, signed out, as Cloudflare delivers them
  const P = config.publicUrl.replace(/\/+$/, '');
  /** The landing page's og:image, when it names one of the og route's form. */
  let ogImage: string | null = null;
  await guard('e2e-public', 'end to end: the public pages', async () => {
    const problems: string[] = [];
    const fixes = new Set<string>();
    const notes: string[] = [];
    const get = (p: string) => deps.fetch(`${P}${p}`, { redirect: 'manual', signal: AbortSignal.timeout(15_000) });
    const FIX_INJECT = 'a Cloudflare feature injects into the page: turn off Rocket Loader, Email Obfuscation, Web Analytics\' automatic setup, Zaraz and JavaScript detections (spec §13.9 "off" list)';
    const FIX_GATEWAY = 'the gateway answers it (spec §13.14): check that halugraph-gateway runs this release and that no Apache or Cloudflare rule rewrites it';
    // the landing page
    const landing = await get('/');
    const html = await landing.text().catch(() => '');
    if (landing.status !== 200) {
      problems.push(`GET / answered HTTP ${landing.status}, not the landing page`);
      fixes.add(FIX_GATEWAY);
    } else {
      const robotsTag = landing.headers.get('x-robots-tag');
      if (robotsTag) {
        problems.push(`the landing page carries X-Robots-Tag: ${robotsTag}`);
        fixes.add('a Cloudflare rule (Transform Rules, managed headers) or Apache adds X-Robots-Tag to the landing page: remove it — the gateway sets it on private answers only');
      }
      const tags = htmlTags(html, ['meta', 'link', 'script']);
      if (!tags.some((t) => t.name === 'link' && t.attrs.rel === 'canonical' && t.attrs.href === `${P}/`)) {
        problems.push(`no <link rel="canonical" href="${P}/">`);
        fixes.add(FIX_GATEWAY);
      }
      const scripts = tags.filter((t) => t.name === 'script');
      const ld = scripts.filter((t) => t.attrs.type === 'application/ld+json' && Object.keys(t.attrs).length === 1);
      const others = scripts.length - ld.length;
      if (others > 0) problems.push(`the landing page has ${others} other <script> tag${others === 1 ? '' : 's'} than its JSON-LD block`);
      if (ld.length > 1) problems.push(`the landing page has ${ld.length} JSON-LD blocks`);
      if (others > 0 || ld.length > 1) fixes.add(FIX_INJECT);
      // exactly one (spec §13.14): none means the gateway did not write it, or a rewrite in front of it stripped it
      if (ld.length === 0) {
        problems.push('the landing page has no JSON-LD block');
        fixes.add(FIX_GATEWAY);
      }
      if (/\/cdn-cgi\//i.test(html)) {
        problems.push('the landing page refers to /cdn-cgi/');
        fixes.add(FIX_INJECT);
      }
      const image = tags.find((t) => t.name === 'meta' && t.attrs.property === 'og:image')?.attrs.content;
      if (image !== undefined && image.startsWith(`${P}/`) && OG_PATH_RE.test(image.slice(P.length))) ogImage = image;
      if (picture && !ogImage) {
        problems.push(image === undefined ? 'no og:image although a picture is installed' : `og:image is ${image}, not ${P}/_/og/editor-<16 hex>.png`);
        fixes.add('restart halugraph-gateway.service (it reads og/ at start); journalctl -u halugraph-gateway names why it skipped the picture');
      }
    }
    // robots.txt: what it means, by RFC 9309, for every crawler that matters here
    const robots = await get('/robots.txt');
    const text = await robots.text().catch(() => '');
    if (robots.status !== 200) {
      problems.push(`robots.txt: HTTP ${robots.status}`);
      fixes.add(FIX_GATEWAY);
    } else {
      const FIX_ROBOTS = "robots.txt must allow the landing page and the picture and keep /_/ closed: Cloudflare's managed robots.txt adds groups in front (fine), but a rule that replaces the file or blocks these bots is not (spec §13.14)";
      for (const agent of ROBOTS_AGENTS) {
        if (robotsVerdict(text, agent, '/') !== 'allow') problems.push(`robots.txt disallows / for ${agent}`);
        if (ogImage && robotsVerdict(text, agent, ogImage) !== 'allow') problems.push(`robots.txt disallows the picture ${ogImage} for ${agent}`);
        if (robotsVerdict(text, agent, '/_/api/me') !== 'disallow') problems.push(`robots.txt allows /_/api/me for ${agent}`);
      }
      if (!robotsSitemaps(text).includes(`${P}/sitemap.xml`)) problems.push(`robots.txt has no line Sitemap: ${P}/sitemap.xml`);
      if (problems.some((p) => p.startsWith('robots.txt'))) fixes.add(FIX_ROBOTS);
      const ours = new Set(robotsTxt({ publicUrl: P, auth: config.auth, signup: Boolean(config.signup), brand: siteBrand(config) }).split('\n').map((l) => l.trim()));
      const extra = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== '' && !ours.has(l));
      if (extra.length) notes.push(`robots.txt has ${extra.length} line${extra.length === 1 ? '' : 's'} the gateway did not write (Cloudflare's managed robots.txt?): ${extra.slice(0, 8).map((l) => JSON.stringify(l.slice(0, 80))).join(', ')}${extra.length > 8 ? ', …' : ''}`);
    }
    // sitemap.xml lists the landing page
    const sitemap = await get('/sitemap.xml');
    const xml = await sitemap.text().catch(() => '');
    const loc = `<loc>${P.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')}/</loc>`;
    if (sitemap.status !== 200 || !xml.includes(loc)) {
      problems.push(sitemap.status !== 200 ? `sitemap.xml: HTTP ${sitemap.status}` : `sitemap.xml does not list ${P}/`);
      fixes.add(FIX_GATEWAY);
    }
    // the default deny survives Apache and Cloudflare: a private answer still says noindex
    const health = await get('/_/health');
    await health.body?.cancel().catch(() => undefined);
    const tag = (health.headers.get('x-robots-tag') ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
    if (tag !== NOINDEX) {
      problems.push(`/_/health ${tag ? `carries X-Robots-Tag: ${tag}` : 'lacks X-Robots-Tag'}, not ${NOINDEX}`);
      fixes.add('Apache or a Cloudflare rule strips X-Robots-Tag from private answers: keep it (spec §13.14 Private answers)');
    }
    if (problems.length) return fail('e2e-public', 'end to end: the public pages', problems.join('; '), [...fixes].join('; '));
    pass('e2e-public', 'end to end: the landing page is indexable, robots.txt and sitemap.xml are right, private answers say noindex', notes.join('; ') || undefined);
  });

  // (spec §13.14) the landing page's og:image, fetched twice (the second time from Cloudflare's cache)
  await guard('e2e-og', 'end to end: the editor screenshot', async () => {
    if (!picture) return skip('e2e-og', 'end to end: the editor screenshot', 'og-file found no picture');
    if (!ogImage) return skip('e2e-og', 'end to end: the editor screenshot', 'the landing page names no og:image (see e2e-public)');
    const url = ogImage;
    const get = () => deps.fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(15_000) });
    const first = await get();
    const bytes = new Uint8Array(await first.arrayBuffer().catch(() => new ArrayBuffer(0)));
    const problems: string[] = [];
    if (first.status !== 200) problems.push(`HTTP ${first.status}`);
    else {
      const type = first.headers.get('content-type') ?? '';
      if (!/^image\/png\s*(;|$)/i.test(type)) problems.push(`content-type ${type || 'missing'}`);
      const s = sniffAsset({ head: bytes.subarray(0, SNIFF_HEAD_BYTES), size: bytes.length });
      if (s.mime !== 'image/png' || s.width !== OG_SIZES.x1[0] || s.height !== OG_SIZES.x1[1]) problems.push(`the answer is ${s.mime === 'image/png' ? `a ${s.width} × ${s.height} PNG` : s.mime}, not a ${OG_SIZES.x1[0]} × ${OG_SIZES.x1[1]} PNG`);
      const cache = first.headers.get('cache-control') ?? '';
      if (!/\bimmutable\b/i.test(cache)) problems.push(`cache-control: ${cache || 'missing'} (not immutable)`);
      const corp = first.headers.get('cross-origin-resource-policy') ?? '';
      if (corp.toLowerCase() !== 'cross-origin') problems.push(`cross-origin-resource-policy: ${corp || 'missing'} (link previewers on other sites need cross-origin)`);
      const robotsTag = first.headers.get('x-robots-tag');
      if (robotsTag) problems.push(`X-Robots-Tag: ${robotsTag} (the picture must be indexable)`);
    }
    if (problems.length) return fail('e2e-og', `end to end: ${url}`, problems.join('; '), 'the gateway answers it (spec §13.14 The editor screenshot): check that no Apache or Cloudflare rule (Transform Rules, Polish, a cache rule that rewrites headers) changes /_/og/ answers');
    const warns: { detail: string; fix: string }[] = [];
    const served = OG_PATH_RE.exec(new URL(url).pathname)?.[1];
    if (served !== picture.hash) warns.push({ detail: `the gateway serves another picture than this release holds (${served}, og/editor.png is ${picture.hash})`, fix: 'sudo systemctl restart halugraph-gateway.service (it reads og/ at start)' });
    const second = await get();
    await second.body?.cancel().catch(() => undefined);
    const status = second.headers.get('cf-cache-status');
    og.cfCacheStatus = status;
    if ((status ?? '').toUpperCase() !== 'HIT') warns.push({ detail: `the second fetch was not a Cloudflare HIT (cf-cache-status: ${status ?? 'missing'})`, fix: 'add halugraph.com/_/og/* to the Cache Rule\'s exceptions next to /_/ui/* and /_/dash/* (spec §13.9; the URLs are named by their content, so caching them is always safe)' });
    if (warns.length) return warn('e2e-og', `end to end: ${url}`, warns.map((w) => w.detail).join('; '), warns.map((w) => w.fix).join('; '));
    pass('e2e-og', `end to end: ${url}`, `${bytes.length} bytes, immutable, cross-origin, cached by Cloudflare`);
  });
  // (installers, spec §13.14 Downloads) the release's desktop packages, as the gateway reads them at its start
  await guard('downloads', 'the desktop downloads', async () => {
    const dir = path.join(app, 'dist', 'downloads');
    const title = `the desktop downloads ${dir}`;
    const fix = 'npm run package, then npm run sign-release at a terminal, then release again (DEPLOY.md)';
    const read = deps.readDownloads ?? ((d: string, release: string) => readDownloads(d, { keys: trustedDownloadKeys({ fromSource: runningFromSource(), insecureDev: false, env: process.env }).keys, release }));
    const r = await read(dir, config.version);
    if (!r.ok && r.missing) return warn('downloads', title, `no ${dir}: the landing page shows no downloads`, fix);
    if (!r.ok) return fail('downloads', title, `the gateway refuses them: ${r.reason}`, r.reason.startsWith('signed with an unknown key') ? `${fix}; the release key must be in src/shared/releaseKeys.ts (spec §14.9)` : fix);
    const d = r.downloads;
    pass('downloads', title, `${d.manifest.release}, seq ${d.manifest.seq}, key ${d.keyId}: ${d.files.map((f) => `${f.name} ${formatSize(f.size)}`).join(', ')}`);
  });

  // (spec §13.13) the publish domain through Cloudflare: the apex redirects, the doctor's probe host is never cached
  if (!pub) {
    skip('e2e-publish-apex', 'end to end: the publish domain', PUBLISH_OFF);
    skip('e2e-publish-site', 'end to end: a published-site host', PUBLISH_OFF);
  } else {
    const scheme = new URL(config.publicUrl).protocol;
    await guard('e2e-publish-apex', `end to end: ${scheme}//${pub.domain}/`, async () => {
      const d = pub.domain;
      const title = `end to end: ${scheme}//${d}/`;
      const get = (url: string) => deps.fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(15_000) });
      const problems: string[] = [];
      const warns: { detail: string; fix: string }[] = [];
      const pins = (await inspectSites()).featuredPins;
      const max = featuredMax(pub);
      const plural = (n: number) => `${n} pin${n === 1 ? '' : 's'}`;
      const res = await get(`${scheme}//${d}/`);
      const header = (name: string) => res.headers.get(name);
      if (!header('cf-ray')) problems.push('no cf-ray header: the request did not pass Cloudflare');
      let shown = '';
      if (res.status === 302) {
        await res.body?.cancel().catch(() => undefined);
        const location = header('location');
        if (location !== `${P}/`) problems.push(`Location ${location ?? 'missing'}, not ${P}/`);
        // (spec §13.16) pins while nothing is shown: every one hidden for a reason the admin card names
        if ((pins ?? 0) > 0 && max > 0) warns.push({ detail: `${plural(pins!)}, none shown — the admin page's Featured works card says why`, fix: "look at the admin page's Featured works card: each pin names its state (a new build waiting for Approve, a takedown, the owner's opt-out …)" });
        shown = `302 to ${P}/ through Cloudflare (${(pins ?? 0) > 0 && max === 0 ? `publishing.max_featured: 0: ${plural(pins!)} kept, none shown` : (pins ?? 0) > 0 ? `${plural(pins!)}, none shown` : 'nothing featured'})`;
      } else if (res.status === 200) {
        // (spec §13.16 Headers) the Featured page, as Cloudflare delivered it (fetch undoes a transfer compression)
        const bytes = Buffer.from(await res.arrayBuffer().catch(() => new ArrayBuffer(0)));
        const html = bytes.toString('utf8');
        const type = header('content-type') ?? '';
        if (!/^text\/html\s*(;|$)/i.test(type)) problems.push(`content-type ${type || 'missing'}, not text/html`);
        const cacheControl = (header('cache-control') ?? '').trim();
        if (cacheControl.toLowerCase() !== 'no-cache') problems.push(`cache-control: ${cacheControl || 'missing'} (not no-cache)`);
        // the gateway names the body it sent (its ETag: the first 32 hex of the body's SHA-256; Cloudflare may weaken it
        // when it compresses, never change it) — so a rewrite in front shows without reading the page's text, which
        // carries workspace text (titles, descriptions, homepages) that may name anything, /cdn-cgi/ too
        const etag = header('etag');
        if (!etag) problems.push('no ETag');
        else if (etag.trim().replace(/^W\//, '') !== `"${createHash('sha256').update(bytes).digest('hex').slice(0, 32)}"`) problems.push(`the body is not the page the gateway sent (its ETag names another SHA-256): something in front of the gateway rewrote it`);
        if ((header('clear-site-data') ?? '').trim() !== '"cookies"') problems.push(`clear-site-data: ${header('clear-site-data') ?? 'missing'} (not "cookies")`);
        if ((header('x-frame-options') ?? '').trim().toUpperCase() !== 'DENY') problems.push(`x-frame-options: ${header('x-frame-options') ?? 'missing'} (not DENY)`);
        const cookie = header('set-cookie');
        if (cookie) problems.push(`a set-cookie header (${cookie.split('=')[0].trim().slice(0, 40)}): the apex keeps no cookies`);
        if (header('x-robots-tag')) problems.push(`x-robots-tag: ${header('x-robots-tag')} (the Featured page is indexable)`);
        if (/HIT/i.test(header('cf-cache-status') ?? '')) problems.push(`cf-cache-status: ${header('cf-cache-status')} (Cloudflare cached the page)`);
        // a Cloudflare feature in a tag of the page: a script, style, picture or frame from /cdn-cgi/, or a link to the
        // apex's own /cdn-cgi/ (Email Obfuscation) — read attribute by attribute, so workspace text (escaped: it never
        // makes a tag; an alt text is its own quoted value; an artist's homepage link is absolute) never counts
        const injected = htmlTags(html, ['script', 'link', 'img', 'iframe', 'a']).some(({ name, attrs }) =>
          [attrs.src, attrs.href].some((v) => v !== undefined && (name === 'a' ? v.trim().startsWith('/cdn-cgi/') : /^\s*(?:https?:\/\/[^/]+)?\/cdn-cgi\//i.test(v))),
        );
        if (injected) problems.push('the page loads /cdn-cgi/ (a Cloudflare feature injected into it)');
        const csp = header('content-security-policy');
        if (!csp) problems.push('no content-security-policy');
        else {
          if (cspDirective(csp, 'frame-src').length === 0) problems.push('the CSP has no frame-src');
          // script-src is exactly the executable inline scripts' hashes — never a data block's (workspace text)
          const scripts = inlineScripts(html);
          const allowed = cspDirective(csp, 'script-src');
          const want = new Set(scripts.executable.map(cspHashOf));
          if (scripts.data.some((t) => allowed.includes(cspHashOf(t)))) problems.push('script-src allows the JSON-LD block (workspace text must never be a script source)');
          if (allowed.length !== want.size || allowed.some((src) => !want.has(src))) problems.push(`script-src does not match the page's executable inline scripts (${want.size} script${want.size === 1 ? '' : 's'} on the page, script-src ${allowed.join(' ') || 'empty'}): a rewrite in front of the gateway`);
        }
        if (pins === 0) problems.push(`featured.json holds no pin, yet ${d} shows a page: is this the gateway on this host's data_dir?`);
        // (spec §13.16 Serving a picture) the page's link-preview picture (its og:image on the apex; none on a page of
        // text cards), twice: never cached by Cloudflare — never a /_/featured/ name in the page's text
        const og = htmlTags(html, ['meta']).find((t) => t.attrs.property === 'og:image')?.attrs.content ?? '';
        let pic: string | undefined;
        try {
          const u = new URL(og, `${scheme}//${d}/`);
          if (og !== '' && u.origin === `${scheme}//${d}` && !u.search && /^\/_\/featured\/[0-9a-f]{32}\.(?:png|jpg|webp)$/.test(u.pathname)) pic = u.pathname;
        } catch {
          // not an address: no picture to fetch
        }
        if (pic) {
          const url = `${scheme}//${d}${pic}`;
          for (let n = 0; n < 2; n++) {
            const p = await get(url);
            await p.body?.cancel().catch(() => undefined);
            const ptype = p.headers.get('content-type') ?? '';
            if (p.status !== 200) problems.push(`the picture ${url}: HTTP ${p.status}`);
            else if (!/^image\//i.test(ptype)) problems.push(`the picture ${url}: content-type ${ptype || 'missing'}`);
            if (/HIT/i.test(p.headers.get('cf-cache-status') ?? '')) problems.push(`the picture ${url}: cf-cache-status: ${p.headers.get('cf-cache-status')} (an unpinned work's picture must go within 5 minutes)`);
            if (!p.headers.get('cf-ray')) problems.push(`the picture ${url}: no cf-ray header`);
          }
        }
        shown = `the Featured page through Cloudflare (${plural(pins ?? 0)}): no-cache, its script hash, no cookie${pic ? '; the picture twice, never cached' : ''}`;
      } else if (res.status === 503) {
        await res.body?.cancel().catch(() => undefined);
        warns.push({ detail: "the gateway can't tell which works to show: the site storage or the ACL — the apex answers 503", fix: 'see the sites-dir and acl findings: the apex shows the page again by itself once the site storage and the ACL can be read' });
      } else {
        await res.body?.cancel().catch(() => undefined);
        problems.push(`HTTP ${res.status}, not 302, 200 or 503`);
      }
      // www. always redirects (spec §13.13 Addresses)
      const www = await get(`${scheme}//www.${d}/`);
      await www.body?.cancel().catch(() => undefined);
      if (www.status !== 302) problems.push(`www.${d} answered HTTP ${www.status}, not 302`);
      else if (www.headers.get('location') !== `${P}/`) problems.push(`www.${d}: Location ${www.headers.get('location') ?? 'missing'}, not ${P}/`);
      if (!www.headers.get('cf-ray')) problems.push(`www.${d}: no cf-ray header: the request did not pass Cloudflare`);
      const fix = `the proxied apex and www records of ${d} (A / AAAA in Cloudflare) and the publish vhost (a2ensite halugraph-publish); in the publish zone Rocket Loader, Email Obfuscation and Zaraz off and no cache exception for the apex or /_/featured/ (spec §13.13 Deployment, §13.16)`;
      if (problems.length) return fail('e2e-publish-apex', title, [...problems, ...warns.map((w) => w.detail)].join('; '), [fix, ...warns.map((w) => w.fix)].join('; '));
      if (warns.length) return warn('e2e-publish-apex', title, warns.map((w) => w.detail).join('; '), warns.map((w) => w.fix).join('; '));
      pass('e2e-publish-apex', title, `${shown}; www.${d} 302${res.status === 302 ? ' too' : ''}`);
    });
    const probe = `${scheme}//doctor.${pub.domain}/hlg-cache-probe.js`;
    await guard('e2e-publish-site', `end to end: ${probe}`, async () => {
      const problems = new Set<string>();
      const etags: (string | null)[] = [];
      for (let i = 0; i < 2; i++) {
        const res = await deps.fetch(probe, { redirect: 'manual', signal: AbortSignal.timeout(15_000) });
        await res.body?.cancel().catch(() => undefined);
        const h = (name: string) => res.headers.get(name);
        if (res.status !== 200) problems.add(`HTTP ${res.status}`);
        const cacheControl = (h('cache-control') ?? '').trim();
        if (cacheControl.toLowerCase() !== 'no-cache') problems.add(`cache-control: ${cacheControl || 'missing'} (not no-cache)`);
        if (/HIT/i.test(h('cf-cache-status') ?? '')) problems.add(`cf-cache-status: ${h('cf-cache-status')} (Cloudflare cached a no-cache answer)`);
        if (!h('cf-ray')) problems.add('no cf-ray header: the request did not pass Cloudflare');
        const cookie = h('set-cookie');
        if (cookie) problems.add(`a set-cookie header (${cookie.split('=')[0].trim().slice(0, 40)}): published sites keep no cookies`);
        if ((h('x-content-type-options') ?? '').toLowerCase() !== 'nosniff') problems.add(`x-content-type-options: ${h('x-content-type-options') || 'missing'} (not nosniff)`);
        etags.push(h('etag'));
      }
      if (!etags[0]) problems.add('no ETag');
      else if (etags[0] !== etags[1]) problems.add(`the ETag changed between the two fetches (${etags[0]} → ${etags[1] ?? 'none'})`);
      const title = `end to end: ${probe}`;
      if (problems.size) {
        return fail('e2e-publish-site', title, [...problems].join('; '), `the proxied * record of ${pub.domain}; the Cache Rule "bypass cache" for the zone; Browser Cache TTL "Respect Existing Headers"; no challenge, rate-limiting or bot rule on the zone (they set cookies) — spec §13.13 Deployment`);
      }
      pass('e2e-publish-site', title, 'fetched twice: 200, no-cache, the same ETag, never cached by Cloudflare, no cookie');
    });
  }
  if (o.slow) skip('e2e-websocket', 'a WebSocket survives 150 s idle', 'needs a signed-in session: open a project page, leave a terminal idle for 3 minutes, type again');

  // (halugraph AI, spec §13.17) the broker's host side: never Google, never the key
  const ai = await halugraphAiFindings(deps, config, app, unlisted ? 'the brand does not list site' : undefined);
  findings.push(...ai.findings);
  if (ai.facts) facts.ai = ai.facts;
  // (brands) not listed: is the broker off as well? No answer is as good (nothing runs)
  const asked = unlisted ? await askHello(deps).catch(() => null) : null;
  const offered = config.brand ? brandAgentsFinding(config.brand, givenAi, asked?.ok ? { broker: asked.answer } : ai.facts) : null;
  if (offered) findings.push(offered);

  // (assistants, spec §13.19) the user's own assistants, asked as their servers ask
  await guard('assistants-dir', 'assistants: the connections', async () => {
    const r = await assistantFindings({ ...deps, listDir: deps.listDir ?? listDirNoFollow }, { ...config, dataDir: config.dataDir ?? '/var/lib/halugraph' });
    findings.push(...r.findings);
    if (r.facts) facts.assistants = r.facts;
  });

  // the probe workspace
  if (o.probe === false) skip('probe', 'probe workspace', '--no-probe');
  else if (!docker || config.backend !== 'docker') skip('probe', 'probe workspace', 'needs Docker and backend: docker');
  // (spec §13.4) the probe's network limits fail for a direction the caps found above need (an ACL override too)
  else await guard('probe', 'probe workspace', async () => findings.push(...(await probeWorkspace(docker, config, deps, { netNeeded }))));

  return { findings, facts, exitCode: exitCodeOf(findings) };
}

/**
 * Two probe containers with the workspace options (uids and numbers from uid_base + 900000, labelled
 * org.halugraph.test): the target listens on 7070; the prober runs `PROBE_SCRIPT` against the host's
 * addresses, the LAN gateway and the target. Everything is removed afterwards. *(spec §13.4)* With a `runner` the
 * probe also installs and checks both network limit trees (`probe:net-limits`, see `probeNetLimitsFinding`): the
 * downlink on the target's bridge right after its network exists, the uplink inside the target container's namespace
 * right after it started; `o.netNeeded` (default: cloud.yaml's `limits` alone) decides per direction whether a failure
 * fails or warns.
 */
export async function probeWorkspace(
  docker: DockerClient,
  config: CloudConfig,
  deps: Pick<DoctorDeps, 'lanGateway'> & Partial<Pick<DoctorDeps, 'runner' | 'netnsIdentity'>>,
  o: { runDir?: string; hostAddrs?: string[]; random?: (n: number) => Uint8Array; netNeeded?: NetCapsNeeded } = {},
): Promise<Finding[]> {
  const rnd = Buffer.from((o.random ?? randomBytes)(4));
  const k = rnd.readUInt32BE(0) % 90_000;
  const runId = `doctor-${rnd.toString('hex')}`;
  const seqs = [PROBE_SEQ_BASE + k, PROBE_SEQ_BASE + k + 1];
  const runDir = o.runDir ?? path.join(path.dirname(config.docker.wsdSocket), 'probe');
  const labels = { [LABEL_TEST]: runId };
  const cleanup: (() => Promise<unknown>)[] = [];
  // (spec §13.4) the network limits: wsd's shaper on this host's real tc (nothing to remove afterwards: the bridge's
  // tree goes with the network, the uplink's with the container's namespace)
  const shaper = deps.runner ? createShaper({ runner: deps.runner, ...(deps.netnsIdentity ? { netnsIdentity: deps.netnsIdentity } : {}) }) : null;
  let caps: { target: ShapingTarget; subnet: string; down: string[]; up: string[] | null } | null = null;
  try {
    const used = (await docker.listNetworks()).flatMap((n) => (n.IPAM?.Config ?? []).map((c) => c.Subnet ?? '')).filter(Boolean);
    const ips: string[] = [];
    let probeOut = '';
    for (const [i, seq] of seqs.entries()) {
      const uid = config.docker.uidBase + seq;
      const subnet = allocateSubnet(config.docker.subnetPool, used, seq);
      if (!subnet) throw new Error('docker.subnet_pool has no free /28 for the probe');
      used.push(subnet);
      await docker.createNetwork(workspaceNetworkSpec({ seq, user: seq, subnet, extraLabels: labels }));
      cleanup.push(() => docker.removeNetwork(workspaceNetworkName(seq)));
      // (spec §13.4) the downlink on the target's real bridge before its container exists, as wsd does: this host's tc,
      // read back by wsd's own parser
      if (i === 0 && shaper) {
        const target = probeCapsTarget(config, seq, subnet);
        caps = { target, subnet, down: await shaper.installDown(target).catch((e: unknown) => [(e as Error).message]), up: null };
      }
      const home = path.join(runDir, String(seq), 'home');
      const run = path.join(runDir, String(seq), 'run');
      await fsp.mkdir(home, { recursive: true, mode: 0o700 });
      await fsp.mkdir(run, { recursive: true, mode: 0o755 });
      cleanup.push(() => fsp.rm(path.join(runDir, String(seq)), { recursive: true, force: true }));
      if (process.getuid?.() === 0) await fsp.chown(home, uid, uid);
      await fsp.writeFile(path.join(run, 'passwd'), passwdFile(uid, 'doctor'), { mode: 0o644 });
      await fsp.writeFile(path.join(run, 'group'), groupFile(uid, 'doctor'), { mode: 0o644 });
      const spec = workspaceContainerSpec({
        seq,
        user: seq,
        login: 'doctor',
        uid,
        maxRunningProjects: 1,
        version: config.version,
        runtime: config.docker.runtime,
        slice: config.docker.slice,
        dns: config.docker.dns,
        cpus: 1,
        memoryBytes: 512 * 1024 * 1024,
        pids: 256,
        tmpBytes: 64 * 1024 * 1024,
        homeSource: home,
        runSource: run,
        extraLabels: labels,
      });
      const target = i === 0;
      const gw = await deps.lanGateway();
      spec.Env = [...spec.Env, `HLG_EXPECT_UID=${uid}`];
      // every address of the host (private ones too): the probe must reach none of them
      spec.Cmd = target ? ['node', '-e', PROBE_TARGET_SCRIPT] : ['node', '-e', PROBE_SCRIPT, ips[0] ?? '-', gw ?? '-', ...(o.hostAddrs ?? everyHostIpv4())];
      if (!target) {
        spec.AttachStdin = true;
        spec.AttachStdout = true;
        spec.AttachStderr = true;
        spec.OpenStdin = true;
        spec.StdinOnce = true;
      }
      const name = workspaceContainerName(seq);
      const id = await docker.createContainer(name, spec);
      cleanup.push(() => docker.removeContainer(id));
      if (target) {
        await docker.startContainer(id);
        const info = await docker.inspectContainer(id);
        ips.push(info?.NetworkSettings?.Networks?.[workspaceNetworkName(seq)]?.IPAddress ?? '-');
        // (spec §13.4) the uplink inside the target's own namespace now that it runs (this inspect: its SandboxKey)
        if (shaper && caps) caps.up = await probeUplink(shaper, config, caps, info, runId);
      } else {
        const sock = await docker.attach(id);
        const done = docker.wait(id, 'next-exit');
        await docker.startContainer(id);
        sock.end(); // the probe reads no input
        const { stdout, stderr } = demuxDockerStream(sock);
        discard(stderr);
        const chunks: Buffer[] = [];
        const reading = (async () => {
          for await (const c of stdout) chunks.push(c as Buffer);
        })();
        const timeout = new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), 90_000).unref());
        if ((await Promise.race([done, timeout])) === 'timeout') {
          await docker.killContainer(id);
        }
        await reading.catch(() => undefined);
        probeOut = Buffer.concat(chunks).toString('utf8');
      }
    }
    const needed = o.netNeeded ?? netCapsNeeded({ limits: config.limits, aclEntries: null, networks: null });
    return [...parseProbeOutput(probeOut), ...(caps ? [probeNetLimitsFinding(caps.target, caps.down, caps.up ?? ['not tested: the probe target did not start'], needed)] : [])];
  } finally {
    for (const c of cleanup.reverse()) await c().catch(() => undefined);
  }
}

/**
 * *(spec §13.4)* What the probe caps its target with: both directions always, at cloud.yaml's caps, else 100 down /
 * 20 up (the owner's caps). Every read of `config.limits` keeps `?.`: `docker.real.test.ts`'s root probe passes a config
 * without `limits` (typed non-optional, so tsc would not flag a dropped `?.`).
 */
function probeCapsTarget(config: CloudConfig, seq: number, subnet: string): ShapingTarget {
  const net = parseCidr(subnet);
  return {
    seq,
    bridge: workspaceBridgeName(seq),
    hostAddress: net ? formatIpv4(net.base + 1) : '0.0.0.0',
    downMbit: config.limits?.netDownMbit ?? 100,
    upMbit: config.limits?.netUpMbit ?? 20,
  };
}

/**
 * *(spec §13.4)* The probe's uplink, as wsd installs it after a start: with runc only (no attempt otherwise), from the
 * target's fresh inspect (`uplinkNetnsOf`: running, named, labelled with this run, on its network only, its SandboxKey),
 * then `installUp` (the netns proof, the tree, the read-back) → what is off, `[]` when in place.
 */
async function probeUplink(shaper: Shaper, config: CloudConfig, caps: { target: ShapingTarget; subnet: string }, info: ContainerInspect | null, runId: string): Promise<string[]> {
  const t = caps.target;
  if (config.docker.runtime !== 'runc') return [`the uplink cap needs docker.runtime: runc, not ${config.docker.runtime} (gVisor takes the container's address into its own network stack)`];
  if (!info) return [`${workspaceContainerName(t.seq)} (uplink): Docker does not know the container it just started`];
  // the probe's container is workspace <seq> of "user" <seq>, labelled with this run (never a real workspace's)
  const u = uplinkNetnsOf(info, { seq: t.seq, user: t.seq, subnet: caps.subnet, test: runId });
  if (!u.ok) return [u.problem];
  return shaper.installUp(t, u.ns).catch((e: unknown) => [(e as Error).message]);
}

/**
 * *(spec §13.4)* `probe:net-limits` from both directions' problems (`[]` = installed and checked): the worst of the two,
 * a direction failing when a cap of it is needed (`netCapsNeeded`) and warning otherwise (the runbook's step before
 * `limits.net_down_mbit` / `net_up_mbit` is set).
 */
function probeNetLimitsFinding(t: ShapingTarget, down: string[], up: string[], needed: NetCapsNeeded): Finding {
  const title = 'probe workspace: network limits (tc on its bridge and inside its container)';
  const dirs = [
    { d: 'down' as const, problems: down, ok: `downlink: installed and checked on ${t.bridge} at ${t.downMbit} Mbit/s`, name: 'downlink' },
    { d: 'up' as const, problems: up, ok: `uplink: installed and checked on ${UPLINK_DEV} of ${workspaceContainerName(t.seq)} at ${t.upMbit} Mbit/s (inside its network namespace)`, name: 'uplink' },
  ];
  const failing = dirs.filter((x) => x.problems.length > 0);
  const detail = dirs.map((x) => (x.problems.length > 0 ? `${x.name}: ${x.problems.join('; ')}` : x.ok)).join('; ');
  if (failing.length === 0) return { id: 'probe:net-limits', status: 'pass', title, detail: `${detail} — this host's tc, read by wsd's parser` };
  const fails = failing.some((x) => needed[x.d]);
  return {
    id: 'probe:net-limits',
    status: fails ? 'fail' : 'warn',
    title,
    detail,
    fix: fails
      ? 'every workspace start with that limit fails the same way: fix tc, the kernel modules or nsenter (net-modules), or remove limits.net_down_mbit / net_up_mbit (and the ACL\'s overrides)'
      : 'fix this before setting limits.net_down_mbit / net_up_mbit in cloud.yaml (net-modules names a missing module or nsenter); until then that direction runs without a limit',
  };
}

// ---------------------------------------------------------------------------
// halugraph-cloud doctor
// ---------------------------------------------------------------------------

export function realDoctorDeps(): DoctorDeps {
  const runner = execRunner();
  return {
    loadConfig: async (f) => (await import('./config')).loadCloudConfig(f),
    async signupFacts(configPath) {
      return (await import('./auth/access')).signupFacts(configPath);
    },
    async checkAcl(config) {
      const acl = await import('./auth/acl');
      // with its kind, as the gateway reads it: a password file must not be readable by others (spec §13.3)
      const file = await acl.readAclFile(config.aclPath, config.insecureDev, config.auth ?? 'github');
      if (!file.ok) return { error: file.error };
      const parsed = acl.parseAcl(file.bytes.toString('utf8'), config.limitsMax, config.auth);
      if (!parsed.ok) return { error: `${parsed.error}${parsed.line ? ` (line ${parsed.line}:${parsed.column ?? 0})` : ''}` };
      // (spec §13.13) what publish-config needs of each entry — never a password hash; (spec §13.4) its network cap
      // overrides, which net-modules counts as caps
      const entries: AclEntrySummary[] = parsed.acl.users.map((u) => ({
        login: u.github ?? u.login ?? '',
        kind: u.github !== undefined ? 'github' : 'password',
        ...(u.id !== undefined ? { id: u.id } : {}),
        ...(u.publish !== undefined ? { publish: u.publish } : {}),
        ...(u.overrides.netDownMbit !== undefined ? { netDownMbit: u.overrides.netDownMbit } : {}),
        ...(u.overrides.netUpMbit !== undefined ? { netUpMbit: u.overrides.netUpMbit } : {}),
        // (spec §13.3 Sign-up with a CD-Key) what signup-store compares with the accounts; never the hash
        ...(config.auth === 'password' ? { hasPassword: u.password !== undefined, role: u.role, ...(u.overrides.quotaGb !== undefined ? { quotaGb: u.overrides.quotaGb } : {}) } : {}),
      }));
      if (config.auth !== 'password') return { error: null, users: parsed.acl.users.length, entries };
      // auth: password — every entry needs a usable hash (the parser already refuses a malformed one; checked again
      // here so doctor never depends on it). Errors name the problem, never the hash.
      const { parsePasswordHash } = await import('./auth/passwords');
      const missing: string[] = [];
      const invalid: { login: string; error: string }[] = [];
      for (const u of parsed.acl.users) {
        const login = u.login ?? u.github ?? '';
        if (u.password === undefined) missing.push(login);
        else {
          const h = parsePasswordHash(u.password);
          if (!h.ok) invalid.push({ login, error: h.error });
        }
      }
      return { error: null, users: parsed.acl.users.length, passwords: { missing, invalid }, entries };
    },
    async loadGatewaySecrets(config, credDir) {
      await (await import('./config')).loadGatewaySecrets(config, { CREDENTIALS_DIRECTORY: credDir });
    },
    async fileInfo(file) {
      const st = await fsp.lstat(file).catch(() => null);
      return st ? { uid: st.uid, gid: st.gid, mode: st.mode, size: st.size, isFile: st.isFile(), isDir: st.isDirectory(), isSymlink: st.isSymbolicLink(), isSocket: st.isSocket() } : null;
    },
    readText: (file) => fsp.readFile(file, 'utf8').catch(() => null),
    async statfs(dir) {
      const s = await fsp.statfs(dir);
      return { bavail: s.bavail, bsize: s.bsize, ffree: s.ffree };
    },
    docker: () => createDockerClient(),
    runner,
    fetch,
    githubApp: (config, pem) => createGithubApp({ appId: config.github.appId, privateKeyPem: pem, apiUrl: config.github.apiUrl, clock: { now: () => Date.now() } }),
    firewallCheck: (config) => createWsdClient(adminSocketPath(config.docker.wsdSocket)).firewallCheck(),
    // as wsd asks: the host's resolver and each of docker.dns
    lookupBlockedHost: (config, name) => lookupName(name, [{ via: "the host's resolver", resolve4: systemResolve4() }, ...config.docker.dns.map((ip) => ({ via: ip, resolve4: systemResolve4([ip]) }))]),
    wsdPing: (config) => createWsdClient(adminSocketPath(config.docker.wsdSocket)).ping(),
    allocatedBytes: (config) => createVolumeManager({ store: config.store, uidBase: config.docker.uidBase, runner, clock: { now: () => Date.now() } }).allocatedBytes(),
    tlsWithoutClientCert: (servername) =>
      new Promise((resolve) => {
        const s = tls.connect({ host: '127.0.0.1', port: 443, servername, rejectUnauthorized: false, timeout: 10_000 }, () => {
          s.write(`GET /_/health HTTP/1.1\r\nHost: ${servername}\r\nConnection: close\r\n\r\n`);
        });
        let head = '';
        s.on('data', (d: Buffer) => {
          if (head.length < 8192) head += d.toString('latin1');
        });
        s.on('timeout', () => s.destroy());
        s.on('error', (e: NodeJS.ErrnoException) => resolve(e.code === 'ECONNREFUSED' ? 'unreachable' : 'refused'));
        s.on('close', () => resolve(classifyDirectAnswer(head) ?? 'refused'));
      }),
    lanGateway: async () => defaultGatewayFromRoute((await fsp.readFile('/proc/net/route', 'utf8').catch(() => '')) ?? ''),
    now: () => Date.now(),
    readBytes: readBytesNoFollow,
    appRoot: appRoot(),
    readDownloads: (dir, release) => readDownloads(dir, { keys: trustedDownloadKeys({ fromSource: runningFromSource(), insecureDev: false, env: process.env }).keys, release }),
    readGatewayFile: readGatewayFileNoFollow,
    listDir: listDirNoFollow,
    treeBytes: treeBytesNoFollow,
    tlsPeer: (servername) => tlsPeerProbe({ host: '127.0.0.1', port: 443, servername }),
    aiControl: (socketPath, line) => aiControlLine(socketPath, line),
    wsdStatus: realWsdStatus,
  };
}

/**
 * *(halugraph AI, spec §13.17)* `DoctorDeps.aiControl` on a real unix socket: the broker's control protocol, one request
 * per connection — write the line and a newline, read one answer line (at most `AI_CONTROL_MAX_ANSWER_BYTES`; a close
 * after an unended line gives that line), then close. Rejects on a timeout, a close without an answer, an answer too
 * long, or a connect error (its `code`, e.g. ENOENT).
 */
export function aiControlLine(socketPath: string, line: string, timeoutMs = 5000): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = net.connect({ path: socketPath });
    let buf = '';
    let done = false;
    const finish = (e: Error | null, answer?: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      s.destroy();
      if (e) reject(e);
      else resolve(answer!);
    };
    const timer = setTimeout(() => finish(new Error(`no answer within ${timeoutMs} ms`)), timeoutMs);
    s.setEncoding('utf8');
    s.on('connect', () => s.write(`${line}\n`));
    s.on('data', (d: string) => {
      buf += d;
      const nl = buf.indexOf('\n');
      if (nl >= 0) finish(null, buf.slice(0, nl));
      else if (buf.length > AI_CONTROL_MAX_ANSWER_BYTES) finish(new Error(`the answer is longer than ${AI_CONTROL_MAX_ANSWER_BYTES} bytes`));
    });
    s.on('end', () => (buf !== '' ? finish(null, buf) : finish(new Error('closed without an answer'))));
    s.on('error', (e) => finish(e));
    s.on('close', () => finish(new Error('closed without an answer')));
  });
}

/**
 * *(spec §13.13)* `DoctorDeps.readGatewayFile` on the real file system: opened `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` (a
 * link is refused, not followed; a FIFO opens at once instead of waiting for a writer), `fstat` a regular file of at
 * most `maxBytes`, then read (stopping past `maxBytes` should it grow). The content goes back to the caller only.
 */
export async function readGatewayFileNoFollow(file: string, maxBytes: number): Promise<GatewayFileRead> {
  let fh: fsp.FileHandle;
  try {
    fh = await fsp.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { ok: false, problem: 'missing' };
    if (code === 'ELOOP') return { ok: false, problem: 'link' };
    if (code === 'ENXIO' || code === 'EISDIR') return { ok: false, problem: 'not-regular' };
    return { ok: false, problem: 'unreadable' };
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) return { ok: false, problem: 'not-regular' };
    if (st.size > maxBytes) return { ok: false, problem: 'too-large' };
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const buf = Buffer.alloc(64 * 1024);
      const { bytesRead } = await fh.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) return { ok: false, problem: 'too-large' };
      chunks.push(buf.subarray(0, bytesRead));
    }
    return { ok: true, text: Buffer.concat(chunks).toString('utf8') };
  } catch {
    return { ok: false, problem: 'unreadable' };
  } finally {
    await fh.close().catch(() => undefined);
  }
}

/** *(spec §13.13)* The names in `dir` when it is a folder itself (lstat: a link to one is not listed); else null. */
export async function listDirNoFollow(dir: string): Promise<string[] | null> {
  try {
    if (!(await fsp.lstat(dir)).isDirectory()) return null;
    return await fsp.readdir(dir);
  } catch {
    return null;
  }
}

/**
 * *(spec §13.13)* The bytes of the regular files below the folder `dir` (lstat sizes; links are neither followed nor
 * counted); null when `dir` is not a folder itself, when something cannot be read, or past `maxEntries` entries.
 */
export async function treeBytesNoFollow(dir: string, maxEntries: number): Promise<number | null> {
  try {
    if (!(await fsp.lstat(dir)).isDirectory()) return null;
    const stack = [dir];
    let entries = 0;
    let bytes = 0;
    while (stack.length > 0) {
      const d = stack.pop()!;
      for (const e of await fsp.readdir(d, { withFileTypes: true })) {
        if (++entries > maxEntries) return null;
        const p = path.join(d, e.name);
        if (e.isDirectory()) stack.push(p);
        else if (e.isFile()) bytes += (await fsp.lstat(p)).size;
      }
    }
    return bytes;
  } catch {
    return null;
  }
}

/**
 * *(spec §13.13 aop-publish)* A TLS handshake to `host:port` for `servername` without a client certificate (as
 * `tlsWithoutClientCert`), a `GET /` when it completes, and the SHA-256 fingerprint of the certificate the server
 * presented — so a catch-all vhost that answers for the name is told apart from the publish vhost. With Authenticated
 * Origin Pulls (TLS 1.3) the client sees the certificate before the server refuses the missing client certificate.
 */
export function tlsPeerProbe(o: { host: string; port: number; servername: string; timeoutMs?: number }): Promise<TlsPeerAnswer> {
  return new Promise((resolve) => {
    let fingerprint256: string | null = null;
    let head = '';
    let done = false;
    const finish = (answer: TlsPeerAnswer['answer']) => {
      if (done) return;
      done = true;
      resolve({ answer, fingerprint256 });
    };
    const s = tls.connect({ host: o.host, port: o.port, servername: o.servername, rejectUnauthorized: false, timeout: o.timeoutMs ?? 10_000 }, () => {
      fingerprint256 = s.getPeerCertificate()?.fingerprint256 || null;
      s.write(`GET / HTTP/1.1\r\nHost: ${o.servername}\r\nConnection: close\r\n\r\n`);
    });
    s.on('data', (d: Buffer) => {
      if (head.length < 8192) head += d.toString('latin1');
    });
    s.on('timeout', () => s.destroy());
    s.on('error', (e: NodeJS.ErrnoException) => finish(e.code === 'ECONNREFUSED' ? 'unreachable' : 'refused'));
    s.on('close', () => finish(classifyDirectAnswer(head) ?? 'refused'));
  });
}

/** `DoctorDeps.readBytes` on the real file system: O_RDONLY | O_NOFOLLOW, a regular file only, at most `maxBytes`. */
export async function readBytesNoFollow(file: string, maxBytes: number): Promise<Uint8Array | null> {
  // O_NONBLOCK: a FIFO planted in the folder is not waited on (then refused: not a regular file)
  const fh = await fsp.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)).catch(() => null);
  if (!fh) return null;
  try {
    const st = await fh.stat();
    if (!st.isFile()) return null;
    const buf = Buffer.alloc(Math.max(0, Math.min(st.size, maxBytes)));
    let n = 0;
    while (n < buf.length) {
      const { bytesRead } = await fh.read(buf, n, buf.length - n, n);
      if (bytesRead === 0) break;
      n += bytesRead;
    }
    return buf.subarray(0, n);
  } catch {
    return null;
  } finally {
    await fh.close().catch(() => undefined);
  }
}

/**
 * What a direct request (no client certificate) got back: `forbidden` for Apache's own 403 (not the gateway's JSON:
 * the Cloudflare-ranges vhost refused the address), `answered` for any other HTTP answer, null when it is not HTTP.
 */
export function classifyDirectAnswer(head: string): 'answered' | 'forbidden' | null {
  const status = /^HTTP\/1\.[01] ([1-5]\d\d)/.exec(head);
  if (!status) return null;
  const headers = head.split('\r\n\r\n')[0];
  if (status[1] === '403' && !/^content-type:\s*application\/json/im.test(headers)) return 'forbidden';
  return 'answered';
}

const USAGE = 'usage: halugraph-cloud doctor [--json] [--slow] [--no-probe] [--config <cloud.yaml>]';

export async function runDoctor(argv: string[], deps: DoctorDeps = realDoctorDeps(), out: (s: string) => void = (s) => void process.stdout.write(s)): Promise<number> {
  let json = false;
  let slow = false;
  let probe = true;
  let configPath = '/etc/halugraph/cloud.yaml';
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') json = true;
    else if (a === '--slow') slow = true;
    else if (a === '--no-probe') probe = false;
    else if (a === '--config' && argv[i + 1] !== undefined) configPath = argv[++i];
    else {
      out(`halugraph-cloud doctor: unknown argument ${JSON.stringify(a)}\n${USAGE}\n`);
      return 1;
    }
  }
  const report = await doctor(deps, { configPath, slow, probe });
  if (json) out(JSON.stringify(report, null, 2) + '\n');
  else {
    for (const f of report.findings) {
      out(`${f.status.toUpperCase().padEnd(4)}  ${f.title}${f.detail ? ` — ${f.detail}` : ''}\n`);
      if (f.fix && (f.status === 'fail' || f.status === 'warn')) out(`      fix: ${f.fix}\n`);
    }
    const n = (s: Status) => report.findings.filter((f) => f.status === s).length;
    out(`\n${n('pass')} passed, ${n('warn')} warnings, ${n('fail')} failures, ${n('skip')} skipped\n`);
  }
  return report.exitCode;
}
