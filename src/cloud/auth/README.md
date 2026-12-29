# src/cloud/auth — identity (cloud mode, M7)

Who may sign in, as whom, for how long — spec §13.3 (login, ACL, sessions, rate limits, revocation) and §13.10
(audit log). Two ways to sign in, one at a time (cloud.yaml `auth:`): `github` (the GitHub App; the default) or
`password` (the ACL is also a password file — for demos; §13.3 "Password sign-in"). Everything here runs in the gateway (user `halugraph`, no host privileges) or in the host CLI
(`halugraph-cloud acl | users | audit`, started as root, which drops to the data folder's owner before it touches
data_dir). Cloud mode is Linux-only; the pure parts (ACL schema and decisions, cookie names, return paths, rate
rules) are OS-neutral.

## Files

*(brands, spec §13.18)* What these routes say goes through `siteBrand(config)` (`../siteBrand.ts`), the refusal page has the brand's
colours, and a brand's `reserved` names count at sign-up beside `signup.reserved_logins`.

| file | what |
|---|---|
| `acl.ts` | `parseAcl(text, limitsMax, kind)` (strict schema, errors with `line:column`; YAML 1.2 only — another `%YAML` directive is refused; `id` a plain decimal; limits between `ACL_LIMIT_MIN` (what wsd accepts) and `limits_max`; the kind follows `auth:` — `github` entries (`github`, `id`) or `password` entries (`login` by `LOGIN_RE`, unique ignoring case, and `password`: a scrypt hash, format and bounds checked at load); an entry of the other kind is invalid with what to write instead; no error quotes any part of a password line — a YAML problem on a line that names `password` (or continues one) says only that the line is not valid, a tag anywhere is "tags (!name) are not allowed", an unknown key that is no plain word is not shown; and on any line the YAML library's words pass only when they quote nothing (`SAFE_YAML_MESSAGES`), else `yamlProblemText` gives a fixed text ("a block scalar header (| or >) with extra characters (not shown)", "a directive the ACL does not take (not shown) …", "not valid YAML here (…; the text is not shown)"), and an invalid login that is not one plain word is not shown either — a password under a misspelled key (`passwd: |…`), on a `%` line or after the login never reaches an error), `zipLimits` *(M7, zip)* (cloud.yaml's site-wide `max_zip_upload_mb` / `download_gb_per_day` in bytes for `GET /_/api/me`; never in a decision's limits, which wsd's `ensure_workspace` takes key for key, and never ACL keys), `decideAcl` (id pin, rename, `cloud-acl-denied` / `cloud-acl-id-mismatch`, limits in bytes; a password entry matches only a password user — an id of 2^50 + n — by login, a GitHub entry only a GitHub user, so no old session of the other kind keeps access after a switch), `entryLogin`, `aclEntryFingerprint` (a SHA-256 of what the entry deciding a user says — login, id, hash, role, limits; not comments or key order; `'none'`), `createAclSource` (root-owned regular file ≤ 1 MiB, not group/other writable, with `auth: password` not readable by others either, UTF-8; reloaded at every login — single flight: callers during a read share the next one, so a burst costs ≤ 2 reads — and when its stat changes, checked every 10 s; `loadedAt` is when the read finished; an invalid file denies new logins, sessions keep the last valid load; `setRevocations`: the standing `users revoke` denials `decide` applies for every caller, each until that user's own entry changes); *(halugraph AI, spec §13.17)* `ai_daily_usd` in both entry kinds: a number 0…1000 with cents at most, or the word `default`; `"5"`, `true` and `Default` are refused. It is kept as written in `AclEntry.aiDailyUsd` and carried as `AclDecision.aiDailyMicroUsd` (micro-USD, or `default`), each only when written. It is never part of `aclEntryFingerprint` (adding or changing it never lifts a `users revoke`) and never a limit sent to wsd |
| `signupStore.ts` | *(spec §13.3 Sign-up with a CD-Key)* `data_dir/gateway/signup.json`: `parseSignup` (strict), `readSignup`, `updateSignup` (the only writer: lock, read, change, check, `.prev`, rename), `createAccountsReader` (for `acl.ts`), the keys (`newCdKey`, `hashCdKey`, `addBatch`, `revokeKeys`, `keyState`), the accounts (`setPassword`, `blockAccount`, `deleteAccount`, `retireAccount`) and `commitSignup`, the last step of a sign-up |
| `access.ts` | `readAccess(config, aclFile)`: acl.yaml with the accounts merged in, for the host commands after the privilege drop; `signupFacts(configFile)`: the same facts from a child, for `acl passwd` and `doctor`, which stay root |
| `cdkeysCli.ts` | `runCdkeysCli`: `cdkeys create / list / revoke` |
| `authContext.ts` | `createAuthContext(deps)`: what the identity routes share (audit line, login limits, the checker, `startSession`) |
| `signupRoutes.ts` | `POST /_/auth/signup` (only with `signup:`): the order of its checks is in the header, the texts in `signupAnswer`; the key comes before everything about logins, `commitSignup` is the commit |
| `accountRoutes.ts` | `POST /_/api/account/password` (only with `signup:`): the order of its checks is in the header; a wrong current password is a 403, never a 401 |
| `currentPassword.ts` | `checkCurrentPassword`: a signed-in user's password once more, under the sign-in's limits (changing it, and *(spec §13.19)* connecting an assistant) |
| `users.ts` | `createUserStore`: `data_dir/users/<id>/profile.json` (schema 1, 0600, atomic), sequence numbers never reused (`users/.seq` under `users/.lock`), `cloud-login-rebound`, renames, `releaseLogin` (`users rebind`); `upsertPasswordLogin(login)` (auth: password: a profile with `source: 'password'` and the id `PASSWORD_ID_BASE + n` — 2^50 + its sequence number, never reused — bound to the login, so a user removed from the ACL and added again gets their workspace back; a login a GitHub profile holds → `cloud-login-rebound`, a bad profile it may concern → `cloud-profile-damaged` with `message`); `parseProfile` keeps `source` and the id's range together, and a GitHub identity in the password range is refused; `checkProfiles()` (unreadable / damaged / newer-schema profiles — the gateway refuses to start on any), `scan()` (a bad profile's readable `login`); listings skip a bad profile of someone else (logged once) and fail loudly only when it may be the answer (its own id, a login its text or JSON names); while a bad profile has no readable login, binding a login anew (a first login, a rename) is paused (`ProfileError` "sign-in of new logins is paused"); a bad profile's readable `seq` counts for the next number, and with `.seq` lost and an unreadable number none is handed out; `ownPreview(userId, previewId)` (spec §13.7 Preview access, every authenticated preview request): the slug and login of that user's own project with that preview id, else null (another user's id, rotated, trashed, a bad profile) — one `stat` on a warm cache, no clone, no other profile read; *(spec §13.13)* `loginIndex()` (the owner of a published site: login → profile, rebuilt at most once a second when the profiles' stat keys changed — a change from the host CLI within 1 s —, this store's own writes at once without a rescan; `maybeDamaged`: the logins a bad profile may hold, answered 503); *(featured, spec §13.16 Artist profile)* the optional `artistName`, `homepage`, `noFeature`, `artistUpdatedAt` — written only by `POST /_/api/artist` through `update`; every other writer (a sign-in, a GitHub rename, `releaseLogin`, a password sign-in) spreads the profile and keeps them (`users.test.ts`); `PROFILE_SCHEMA` stays 1 |
| `sessions.ts` | `createSessionStore`: 32-byte cookie values, files named by their SHA-256, idle 72 h / absolute 14 days, `lastUsedAt` written at most every 5 min, 20 per user (`cap`), `onEnded`; who holds which file is kept in memory (`endAllFor`, `end`, `usersWithSessions` read only new files); `sweepExpired` (hourly, from the revocation sweep); `peek(publicId)` (spec §13.7 Preview access: is a preview cookie's session alive?) reads a session without touching it — never `lastUsedAt`, never the file — from the same in-memory index (one look-up, one file read; an id not seen since a start lists the folder once), and ends an expired one (`onEnded`, `expired`) |
| `tokens.ts` | `createTokenVault`: GitHub user tokens in memory only, ≤ 8 h, keyed by session public id |
| `github.ts` | `createGithubUserApi`: authorize URL (PKCE S256, `allow_signup=false`, constant `redirect_uri`), code exchange, `GET /user`, `pushableRepos` (with `defaultBranch` from GitHub's `default_branch`, left out unless `isValidBranchName`); timeouts, no redirects, ≤ 1 MiB, `GithubError` without secrets |
| `allocation.ts` | the store budget at a first login (spec §13.5): the sum of all quotas within `store.budget_gb` (× `overcommit` for sparse images), else `cloud-store-full`; profiles the gateway cannot use count too (by id and readable login); accounts made with a CD-Key by their own quota, a retired login that signed in again as a user no longer in the ACL; `everyProfile`, `allocatedBytes` (also the admin page's sum) |
| `loginRecords.ts` | login records (`state`, PKCE verifier, return path, the client's network `client` — its /64 or IPv4 address; 10 min; single use), `safeReturnPath` (it limits its input, not its output, so it runs once per return: the callback answers its record's return as kept) and `signedInLocation` (where a signed-in user goes: the validated return, `/` → `/<login>/` — the password sign-in and the "already signed in" redirects); pending records are capped per network (`PENDING_PER_NETWORK`: /64 50, /56 500, /48 2500, IPv4 50, /24 500) and at 10 000 in all — a network over its cap loses its own oldest, the store over its cap evicts from the busiest network (down its busiest /56 and /64), so a flood never evicts another network's pending sign-in |
| `loginStartAudit.ts` | `aggregateLoginStarts(audit)`: the gateway's audit log with `login-started` bounded per network (IPv6 /48, IPv4 /24): 5 lines a minute, then one summary line (`aggregated: N more login start(s) from <network> in the minute from <time>`); and in all (round 6): 60 start lines a minute (`LOGIN_START_LINES_PER_MINUTE`), the rest in one global line (`aggregated: N more login start(s) since <time>`, no `ip`) — a network reaches its 5 only with lines written, so summaries stay ≤ 60 / 5 a minute; while the log has more than 64 lines waiting a start is counted (not refused) and a summary without room is folded into the global line; summaries at the minute's end, by a one-shot timer, `flush()` or `close()`; while the last write failed a counted start is written (a broken log still refuses), and `AuditBusyError` (a full queue) refuses that start without turning the counting off; strangers' `login-refused` lines (no actor: `cloud-login-state: …`, `github: …`, `CALLBACK_KINDS`; and the password sign-in's `cloud-password-wrong: …`, `cloud-rate-limited: …`, `cloud-acl-invalid: …`, `PASSWORD_REFUSAL_KINDS`, summaries counting `sign-in attempt(s)`) go through one `createRefusalAudit` limiter per kind (`perClient: false`: 3 a minute per /56, 5 per /48 or IPv4 /24, 60 in all, 16 in flight, back off at 64 waiting; summaries `cloud-login-state: aggregated: N more callback(s) …`), written without the callback waiting; `close(waitMs)` lets them wait for their lines in flight first; passes `pending()` through; *(sign-up)* `signup-refused` that needed no valid key (`SIGNUP_REFUSAL_KINDS`) is bounded the same way |
| `passwords.ts` | scrypt hashes `scrypt$N$r$p$salt$hash` (`hashPassword`, `verifyPassword` and sync variants, `parsePasswordHash`: N a power of two 2^14–2^20, r 8–16, p 1 (p adds CPU without memory, and the dummy hash copies the ACL's parameters), at most 256 MiB of scrypt memory per check, 16-byte salt and 32-byte hash in canonical base64; NFC; errors never quote the text), `passwordProblem` (≥ 8 characters, ≤ 1024 bytes, no control characters), `createPasswordChecker` (2 at a time — libuv keeps threads for the gateway's file reads — and 32 waiting, then `PasswordCheckerBusy`; `admit()` takes a place before anything else and its `check` never meets busy; no usable hash → the same derivation against a dummy hash with `typicalParams` of the ACL, never a match; constant-time compare), `PASSWORD_ID_BASE` / `isPasswordUserId` |
| `aclPasswd.ts` | `acl passwd`: `setAclPassword` (pure: one user's hash and role in a valid password ACL, edited on the text so comments, order and spacing stay; flow style → the YAML document re-serialized; the result is parsed again and must hold exactly the change), `writeAclKeeping` (atomic, the old owner and mode — never wider than 0640 (`PASSWORD_FILE_MODE`): a password file readable by others is tightened and the caller told, `modeFixed`; refuses a symbolic link, anything but a regular file, and a file changed since it was read — `aclFileKey`; a missing file is created 0640) |
| `passwordInput.ts` | the password of `acl passwd` / `acl hash`: twice without echo on a terminal (`readHidden`: raw mode, Ctrl-C / Ctrl-D cancel, backspace), else the first line of stdin (`readOneLine`, ≤ 8 KiB), announced with one line on stderr (`STDIN_NOTICE`: not hidden, asked once); `readNewPassword` applies `passwordProblem` |
| `routes.ts` | `authRoutes` (a `GatewayModule`; `createAuthRoutes({passwordChecker})` for tests): with `auth: github` `/_/auth/login`, `/_/auth/callback`; with `auth: password` `GET /_/auth/login` → 302 `/_/signin[?return=]` and `POST /_/auth/password`; *(spec §13.3 Already signed in)* a browser whose session's user the ACL admits (`signedInUser`) gets 302 to its account from `/_/auth/login` instead — with `auth: password` for every return (`signedInLocation` from `loginRecords.ts`: the validated return, `/` → `/<login>/`), with `auth: github` for no return or return `/` → `/<login>/` (any other return, even one the return rule refuses, is a re-authorization and starts the GitHub login) — before the rate limit, with no record, cookie or audit line (below; the GitHub routes do not exist; a successful sign-in gives its `login` tokens back — `refundLevels`); in both `/_/api/logout`, `/_/api/sessions`, `DELETE /_/api/sessions/:id`, `/_/api/sessions/end-all`; no global login bucket (only the per-network `login` buckets); a callback with a valid login record and `state` takes only its own `login` token (the /64 or IPv4 address: its start took every level, the record is single use — so a user who got a start through can always finish), one that fails the state check takes every level; `LOGIN_REFUSALS` (every `LoginRefusal`, checked against Appendix A.5); a damaged profile this sign-in may concern → 503 "Sign-in is paused" (`cloud-profile-damaged`, logged); a sign-in at a browser that still holds a session ends it (another user's: `logout`; the same user's: replaced); audits session ends by expiry and the cap (`SessionStore.onEnded`) |
| `revoke.ts` | `startRevocation`: ACL removals and `users revoke` / `rebind` markers → sessions end (`revoked`), workspace stopped (`'acl'`), audited, within 15 s; each sweep ends every denied id's sessions first, then runs the stops side by side (one in flight per id, waited for at most 3 s: one hung stop delays nobody); a `revoke` marker is a standing denial (re-applied every 5 s, handed to the ACL source) until that user's own ACL entry changes (`aclEntryFingerprint`, recorded in the marker as `aclEntry` when applied — another user's `acl passwd` never lifts it; removed → lifted, the ACL denies anyway); a changed password (auth: password) ends that login's sessions made before the load that brought it (`password-changed`; what was seen is kept in `gateway/password-seen.json` as SHA-256s, so a change while the gateway was down counts too; a login that leaves the file keeps its last SHA-256, so removed and added back with another hash — even between two sweeps — is a change, with the same hash it is not); a stop counts only when wsd confirmed it (else retried, audited "stop failed, retrying"); a bad profile is denied by id; hourly expired-session sweep; the same sweep writes the host CLI's audit records (`hostAudit.ts`) |
| `audit.ts` | `createAuditLog`: `data_dir/gateway/audit/audit-YYYY-MM.jsonl`, HMAC chain, redaction, 12 months, the HMAC'd head `audit-head.json` (the newest line: cut lines or a removed newest file fail `verify`), `verify`; a bounded queue (round 5): at most `AUDIT_MAX_QUEUED` (2000) lines wait, past that a write fails at once with `AuditBusyError` (its caller refuses its action), `pending()` / `auditBacklog(audit)` for best-effort writers (`../gateway/refusalAudit.ts`, `loginStartAudit.ts`); `idle()` / `auditIdle(audit)`: settles when no line waits or is being written (the gateway's `close()` waits for it; `loginStartAudit.ts` passes it through); `IDENTITY_AUDIT_EVENTS` (the events this area writes, typed) |
| `hostAudit.ts` | audit records of the host CLI (`data_dir/gateway/host-audit/*.json`; `volume-retired`, `workspace-stopped`, `site-unpublished` / `site-blocked` / `site-unblocked`, *(featured)* `featured-pin` / `featured-move` / `featured-unpin`): `beginHostAudit` before the action (no record → no action), `finish` with the outcome, *(featured)* `cancel` when the action changed nothing; `drainHostAudit` (the gateway) writes them into the log in order, at least once; a record pending 30 min is audited as "outcome unknown"; a damaged one is set aside as `.invalid` |
| `rateLimit.ts` | `createFailureLimiter` (auth: password: 10 failed sign-ins per login and network — `failureNetwork`: IPv6 /56, IPv4 /24 — and 100 per login from all networks, per 10 min, `PASSWORD_FAILURE_RULE` / `PASSWORD_FAILURE_LOGIN_RULE`, so one address locks a login only for itself; an attempt reserves at both levels before its check and a success gives both back, so concurrent guesses cannot pass a check-then-count; keyed by the login as typed, known or not); `createSuccessLimiter` (auth: password: 20 successful sign-ins per login per 10 min, `PASSWORD_SUCCESS_RULE`; reserved before the check, given back when it fails — the bound that keeps `refundLevels` from making right-password sign-ins unlimited); `refundLevels` (a successful password sign-in's `login` tokens back: a workshop behind one NAT); `createRateLimiter`: the token buckets of §13.3 (`RATE_RULES`); per-IP buckets key an IPv6 client by its /64 (`ipRateKey`); `login` is hierarchical (`ipHierarchy`, `LOGIN_PREFIX_RULES`): 20 per 10 min per /64 or IPv4 address and also 200 per /56, 1000 per /48, 200 per IPv4 /24 — a request takes a token from every level only when all have one; *(spec §13.13)* `site` and `site-bytes` are hierarchical the same way (`SITE_PREFIX_RULES` / `SITE_BYTES_PREFIX_RULES`: ×4 a client per IPv6 /56, ×10 per /48 and per IPv4 /24 — one /48 is not 65 536 budgets of public site traffic), and `take` gains an optional `cost` (MiB for `site-bytes`); `preview-handoff` (spec §13.7 Preview access): the hand-offs and completions of one session together, 30 a minute, burst 30, keyed by the session as given; *(M7, zip; spec §13.15)* `download` (20 an hour per user), `download-bytes` (MB per user, `download_gb_per_day` × 1000 a day — the gateway passes the rule —) and `upload` (10 an hour per user), with `peek` (what `take` would answer, nothing taken, no bucket made) and `charge` (taken unconditionally, a debt allowed; `left` the lowest level after it) for the download budget: checked at the mint, charged as the stream sends; *(halugraph AI, spec §13.17)* the broker's own buckets, keyed by the user id: `ai` (requests: 120, 2 a second; taken first), `ai-bytes` (body MiB with a `cost`: 512, 512 a minute) and `ai-count` (Google's countTokens refinements: 10, one per 6 s); `takeLevels(…, 'own' | 'networks')` takes only the narrowest level or only the aggregates (a valid login callback: `own`; a limiter without levels falls back: `own` → `take`, `networks` → nothing); no global bucket (`login-global` stays in the contract, unused); past `maxKeys` the least recently used bucket goes (O(1)) |
| `cookies.ts` | `__Host-halugraph` / `__Host-halugraph-login` over https, `hlg_session` / `hlg_login` over http; `serializeCookie` (`SameSite=None` and `Partitioned` each need `Secure`), `readCookie`, `readCookies` (every value of a name, in order); the preview cookies of spec §13.7 (`previewCookieName` / `previewStateCookieName`: `__Host-halugraph-preview` / `-preview-state`, `hlg_preview` / `hlg_preview_state` over http; `previewCookieAttrs`: `Path=/; Max-Age; Secure; HttpOnly; SameSite=None; Partitioned` over https and http alike — variant A) |
| `cli.ts` | `runAclCli` (`acl check [file]`: the kind and the list, never a hash; `acl passwd <login> [--role admin\|user] [--file <acl.yaml>]`: never an invalid ACL, one of the other kind or the installed ACL of `auth: github`, the edit tried before the password is asked, a mode wider than 0640 tightened and said; `users list` / `retire` count a revoke marker only while it stands against the installed ACL; `acl hash`: no cloud.yaml needed), `runUsersCli` (`list`, `revoke <login>` / `revoke --id <n>`, `rebind`, `retire`; "no user X" names every profile that cannot be read and may be X's, with `revoke --id`), `runAuditCli` (`audit verify`, with the newest line's time); root: reads the ACL / the key / wsd's `admin.sock` first, then drops privileges; `wsdAdminSocket`, `connectWsdAdmin` |
| `files.ts` | private files: 0700 folders, 0600 atomic writes (mode and owner set through the open file; `O_NOFOLLOW`), owner of the data folder when root writes, a cross-process lock (it names pid, boot and start time; a stale one is taken over by one process only: the header says how); `dropToDataOwner` (the root CLI becomes the data folder's owner: setgroups, setgid, setuid) |
| `timers.ts` | injectable intervals (`realTimers` are unref'd) |
| `testTimers.ts`, `testConfig.ts`, `testPrivileges.ts`, `testAuthGateway.ts` | test-only: a fake clock with a manual interval scheduler, a complete `CloudConfig`, a process whose ids the test controls (the privilege drop), a stand-in for the gateway core around `authRoutes` (the fake GitHub with `auth: github`, none with `auth: password`) |
| `testSignup.ts`, `testSignupWriter.ts` | test-only: keys and accounts in a data folder; a program that writes the accounts file from another process |
| `testLockHolder.ts` | test-only: a program that takes the same stale locks as its siblings (`files.test.ts`) |

`../testing/fakeGithub.ts` (also this area) is the fake GitHub for every cloud test: OAuth with a consent page
(or `?login=`), the user API (repositories with `default_branch`: `main` unless `FakeRepo.defaultBranch` names
another), the App API with RS256 JWTs, installation tokens limited to their repositories
(`tokenRepo` for `createFakeGitHttp`), a `gitHandler` hook, controls (rename, revoke an installation, push
permission, expire tokens) and a record of every request.

## Password sign-in (`auth: password`)

`POST /_/auth/password` with `{login, password, return?}` (the core's Origin / JSON / Fetch Metadata checks apply):

1. the body: strings, login ≤ 100 characters, password ≤ 1024 bytes (else 400);
2. the `login` rate limits per address and network (429, not audited — like a callback that fails its checks);
3. a place in the checker (`admit()`: 2 checking, 32 waiting; full → 503 `busy`, `Retry-After: 2`) **before anything
   else**, so a burst is turned away at once instead of queueing in front of the ACL read;
4. the ACL is re-read (single flight); one failure of the login from the client's network is reserved (10 per login and
   IPv6 /56 or IPv4 /24, 100 per login in all, per 10 min; spent → 429 `cloud-rate-limited`, audited "… from this
   network" / "… from all networks"); an invalid ACL → 503 `cloud-acl-invalid`; one **sign-in** of the login is
   reserved (20 per login per 10 min, `createSuccessLimiter`; spent → 429 `cloud-rate-limited`, audited "too many
   sign-ins for …") — so the address refund of step 6 never makes right-password sign-ins unlimited (one user looping
   them would hold the checker and write two audit lines a time);
5. the check: an unknown login or an entry without a hash is checked against a dummy hash with the ACL's usual
   parameters, so **every failure is the same 401 "Wrong login or password" (`cloud-password-wrong`) after the same
   work**, audited the same way (no actor, bounded per network; an unknown login is not named — it may be a password
   typed into the wrong field); a failed check gives its sign-in back (wrong passwords never use the 20 up);
6. a success gives the failure reservation back and keeps its sign-in; a known password profile is decided first (a standing `users revoke` →
   403, the profile untouched); a first sign-in must fit the store budget; the profile is bound (2^50 + n); the ACL
   decides it with its id; a **new** session starts as after the GitHub callback (the browser's session ends first) —
   and once it exists the newest valid ACL must still hold the hash that was checked (else it ends again: 401, audited
   `cloud-password-wrong: the password changed while it was being checked`) → 200 `{redirect}` (the validated
   `return`, else `/<login>/`), the session cookie, and the `login` tokens of the address and its networks back.

**Changing a password** (`acl passwd`, or any edit of an entry's hash) ends the sessions made with the old one within
the 15 s of revocation (`revoke.ts`, audited `session-ended` with reason `password-changed: N session(s) ended`); a
sign-in with the new password right after the change stays.

Passwords and hashes are never logged, audited or printed (only `acl hash` prints a hash). The timing claim is tested
twice: deterministically (the route derives once per attempt, with the real hashes' parameters, also for an unknown
login — `passwordRoutes.test.ts`) and by CPU time (`cpuMs`: unknown login vs wrong password within a factor of 2 —
`passwords.test.ts`).

## Accounts made with a CD-Key (spec §13.3)

The accounts live in `signup.json`, not in acl.yaml, which only root writes. `createAclSource` reads both files and
merges them (`mergeAccounts`; acl.yaml wins, an account is never an admin), so every decision, limit and revocation
works on one list. Rules that are easy to break:

* **Every reader of the ACL uses the merged view**: the gateway through `AclSource`, a host command through `readAccess`.
  With acl.yaml alone, `users retire` would take a signed-up person for a stranger and empty their workspace.
* **Cannot tell is not "no".** While the file cannot be used, `readAccess().decide` is null, `entryFingerprintIn` is undefined (no
  revoke marker is removed) and a sign-in that would be a 401 is a 503 `cloud-accounts-unavailable`, for every login.
* **An invalid acl.yaml does not hold the accounts back**: `lastValid()` is merged again whenever they change, so a deletion, a new
  password or a block ends sessions while the operator still repairs the other file.
* **An entry without a password admits nobody by itself**, but a session matches it by login. `withAccounts` leaves it out while the
  accounts are not known, and an admin's also without `signup:`.
* **A block is in the file, not only in a marker**: an older release, or a cloud.yaml without `signup:`, removes markers of
  logins it does not know.
* **Root never opens the file.** Host commands drop root first; `acl passwd` and `doctor` ask a child.
* **Keys, passwords and hashes are never printed or logged.** `cdkeys create` writes the keys to its `--out` file, once.
* **A password change starts its session after the reload** that brought the new hash: the sweep ends every session older than
  that load, so one made before it would end too. The hash is replaced only if it is still the one that was checked.
* `allocation.ts` counts an account from the moment it is made until `users retire` (and again after a later sign-in); the table is in its header.

Diagnostic codes (Appendix A.5): `cloud-accounts-unavailable`; for the sign-up `cloud-cdkey-*`, `cloud-login-form`,
`cloud-login-taken`, `cloud-password-weak`, `cloud-signup-closed`, `cloud-signup-signin`, `cloud-store-full`.

## Audit events

Kebab-case, as spec §13.10 lists them (`audit.test.ts` checks `IDENTITY_AUDIT_EVENTS` against the spec):

| event | written by | when |
|---|---|---|
| `login-started` | `routes.ts` (`loginStartAudit.ts`) | `GET /_/auth/login` (a failure → 503, no login cookie); above 5 a minute per network one summary line, reason `aggregated: N more login start(s) from <network> in the minute from <time>`, `ip` the network; above 60 lines a minute in all (or while the log has more than 64 lines waiting) one global line, reason `aggregated: N more login start(s) since <time>`, no `ip` (round 6); a counted start is refused only while the last write failed |
| `login-succeeded` | `routes.ts` | the callback or the password sign-in created the session (reason `<role>[, first login][, password]`; a failure → 503, the session is ended again) |
| `login-refused` | `routes.ts` (`loginStartAudit.ts`) | reason `<code>: …` (`cloud-login-state`, `cloud-acl-*`, `cloud-login-rebound`, `cloud-password-wrong`, `cloud-profile-damaged`, `cloud-store-full`: `LOGIN_REFUSALS`, Appendix A.5), or `github: …` (GitHub answered an `error`, or the exchange / `GET /user` failed); password sign-in: `cloud-password-wrong: <login>` / `… an unknown login`, `cloud-rate-limited: too many failed sign-ins for …` / `cloud-rate-limited: too many sign-ins for …` (a login's 20 sign-ins spent), `cloud-acl-invalid: …` without an actor (bounded like strangers' callbacks), refusals of a user with the right password with the actor (or the login as target before a profile exists), rate limited 5 per 10 min; a callback over its rate limit is answered 429 and not audited; without an actor (`cloud-login-state: …`, `github: …`) best effort and bounded (round 6): 3 a minute per /56, 5 per /48 or IPv4 /24, 60 in all per kind, the rest in summaries that keep the kind (`cloud-login-state: aggregated: N more callback(s) from <network> in the minute from <time>` / `… since <time>`) |
| `logout` | `routes.ts` | `POST /_/api/logout`; also the other user's session a login at a shared browser ends (a session the ACL no longer admits, a sign-in link that names its return, a password form loaded before) |
| `session-ended` | `routes.ts`, `revoke.ts` | reason `logout: ended from the session list`, `logout: replaced by a new sign-in at this browser`, `end-all: N session(s)`, `expired`, `cap`, `rebind: …`, `password-changed: N session(s) ended` (`gateway/auditEvents.test.ts` checks them against spec §13.10) |
| `acl-loaded` / `acl-invalid` | `revoke.ts` | at start and at every change (SHA-256, entry count / the error) |
| `revoked` | `revoke.ts` | an ACL removal (reason `<code>: N session(s) ended[, workspace stopped \| , workspace stop failed, retrying]`; a stop that ended after the sweep stopped waiting is reported by the next sweep: `<code>: 0 session(s) ended, workspace stopped`), a `users revoke` applied (`halugraph-cloud users revoke: …`) or still in force when access came back (`… (still in force): …`), a profile that cannot be used (`cloud-acl-denied: the profile cannot be used (<kind>)`) |
| `volume-retired` | `cli.ts` → `hostAudit.ts` → `revoke.ts` | `users retire` (result and the retired image) |
| `workspace-stopped` | `gateway/workspacesCli.ts` → `hostAudit.ts` → `revoke.ts` | the host CLI's `workspaces stop` / `stop-all` (the gateway writes its own stops itself) |
| `featured-pin` / `featured-move` | `gateway/sitesCli.ts` → `hostAudit.ts` → `revoke.ts` | *(featured, spec §13.16)* the host CLI's `sites pin` (`at <n>, build <compile>`; `approved build <compile>[, at <n>]`; `<from> → <to>`; a store refusal `failed`, `refused <code>`) |
| `featured-unpin` | `gateway/sitesCli.ts`, `cli.ts` → `hostAudit.ts` → `revoke.ts` | *(featured)* `sites unpin` (`cli`), and every pin `sites unpublish` / `sites block` / `users retire` remove (`quarantined`, `blocked`, `retired`) |
| `account-created` / `signup-refused` / `account-password-changed` | `signupRoutes.ts`, `accountRoutes.ts` | *(spec §13.3 Sign-up with a CD-Key)* reason `CD-Key friends-1 #17`; `<code>` |
| `cdkeys-created` / `cdkeys-revoked` | `cdkeysCli.ts` → `hostAudit.ts` → `revoke.ts` | target `batch friends-1`, how many keys; never a key |
| `account-password-set` / `account-blocked` / `account-deleted` | `cli.ts` → `hostAudit.ts` → `revoke.ts` | `users passwd`, `users revoke`, `users delete` of an account made with a CD-Key |

## `users retire <login>`

Asks wsd (`retire`, on its host-only socket `admin.sock` next to `docker.wsd_socket` — never the gateway's
`wsd.sock`; the connection is opened as root before the privilege drop, the request sent after it) to stop the workspace and move the image to
`retired/<n>-<yyyymmddThhmmssZ>.img`. Docker backend only (the process backend has no wsd: a clear error naming the
plain home folder). Refused while the user may still sign in — the installed ACL lets them in and no `users revoke`
marker exists, or the ACL is invalid — because a signed-in user would get a new, empty image. Writes its audit record
before asking wsd (no record → nothing retired) and the outcome after. The profile and number stay.

*(featured, spec §13.16)* The same site-store write that unpublishes the user's sites removes every pin of the user
(`featured.json` first, also pins without a site left): each is printed ("unpinned <login>/<slug> from the Featured
page (was N)") and recorded as `featured-unpin` (reason `retired`, the typed constant `FEATURED_UNPIN`); a removal the
store could not write is a warning (`FEATURED_WRITE_WARNING`) — the gateway's featured sweep removes the pin.

## Rules

* **Fail closed.** No valid ACL → nobody signs in (`cloud-acl-invalid`); nothing ever falls back to "allow". A
  bad profile (unreadable, damaged, newer schema) stops the gateway's start (`checkProfiles`); at run time it is
  skipped by listings of other users (logged) but never by a lookup it may answer (its id, a login its text names),
  and the revocation sweep treats its user as denied. One whose login cannot be read pauses every new binding of a
  login (503 `cloud-profile-damaged`), so a login is never bound to two ids once it is repaired.
* **No bucket strangers share.** Login rate limits and pending login records are per network (/64 → /56 → /48,
  IPv4 → /24); a flood is bounded where it comes from and never locks out or evicts anyone elsewhere. Inside a
  network, neighbours can use up the aggregates for new starts, but never a callback with a valid login record: it
  takes only its own token, so a user who got a start through can always finish (round 5).
* **A revocation stands.** A `users revoke` marker denies its id in every ACL decision and is re-applied every
  5 s (sessions ended, workspace stopped again) until that user's own ACL entry changes — never by an edit of anyone
  else's entry (another user's `acl passwd`), in either `auth:` mode; a workspace stop counts only when wsd confirmed
  it.
* **A new password ends the old one's sessions** (auth: password): within 15 s, without a sign-in, also across a
  gateway restart.
* **Root never writes into data_dir.** The host CLI reads what needs root (the ACL, the session key, wsd's admin
  socket) and then drops to the data folder's owner for good before it touches data_dir (`dropToDataOwner`).
* **Never store or log a secret.** The cookie value, the login record id and `state` are stored only as SHA-256;
  GitHub tokens live in memory; the audit log redacts token-like strings; errors never contain a token, the client
  secret, `code` or the verifier. Passwords and their hashes never reach the journal, the audit log or an error
  (`passwordRoutes.test.ts` reads both after typing passwords into every field).
* **Logins cannot be probed** (auth: password): every failure is the same 401 after the same work, and the per-login
  lockout counts unknown logins exactly like known ones. **One address cannot lock a login out for everyone**: failures
  count per login and network (10) before they count per login (100).
* **Load is shed at the door** (auth: password): an attempt takes its place in the checker (2 + 32) before it reads
  the ACL or counts a failure; past that, 503 `busy` at once (a busy refusal takes no failure and no sign-in), and
  every early answer (a locked login, a spent login, an invalid ACL) gives its place back (`passwordRoutes.test.ts`).
* **Right passwords are bounded too** (auth: password): 20 sign-ins per login per 10 min, so the address refund that
  keeps a workshop behind one NAT signing in never lets one user loop sign-ins (each a ~100 ms check and audit lines).
* **Every login re-reads the ACL** and decides against that fresh load; existing sessions use the last valid load.
* **The host CLI never writes sessions or the audit log**: it leaves markers (`gateway/revocations/<id>.json`)
  and audit records (`gateway/host-audit/`) that the gateway applies, so `onEnded` (WebSocket close 4403, token
  drop) and the audit chain stay in one process. Its files take the data folder's owner.
* **A failed audit write refuses a login start and a login** (503; spec §13.3, §13.10) and a host CLI action whose
  record cannot be written; ending access (logout, one session, end-all, revocation, rebind) is never refused —
  the failure goes to the journal. `routes.test.ts` and `revoke.test.ts` inject a failing audit log to prove both.
* **Strangers' lines are best effort and bounded** (round 6). `login-started` beyond its network's 5 or the 60 a
  minute, and `login-refused` lines without an actor, are counted into summary lines and back off while the audit
  log has more than 64 lines waiting, so strangers never fill its 2000-line queue and make the writes that must
  refuse their action fail (`loginStartAudit.test.ts`; `routes.test.ts`: a flood of bogus callbacks from three /48s
  keeps the queue ≤ 64 while a stranger signs in). A full queue (`AuditBusyError`) is not a broken log: it never
  turns the counting off.
* Library code takes a `Clock` (no `Date.now`) and `Timers`; tests use `manualTimers()` / `fakeClock()`.

## Testing

```bash
npx vitest run src/cloud/auth src/cloud/testing/fakeGithub.test.ts src/cloud/gateway/auditEvents.test.ts
npx vitest run src/cloud/integration/password.test.ts     # the password sign-in through the real gateway
npx tsc --noEmit -p tsconfig.json 2>&1 | grep -E 'src/cloud/auth|src/cloud/testing/fakeGithub'   # prints nothing
```

Tests use temp folders (`fs.mkdtemp`), port 0, the fake GitHub and a fake clock; nothing contacts GitHub. File
checks that need POSIX modes, owners, FIFOs or symlinks skip on Windows with "cloud mode is Linux-only (spec §13)"
in their title; the pure parts run everywhere. The privilege drop is tested with `fakePrivileges` (dropping root
needs root): data_dir's folders are `0000` until the fake drop and the ACL afterwards, so touching either at the
wrong time fails the test (those tests skip when run as root, who ignores modes). `routes.test.ts` drives the routes through a small stand-in for the
gateway core (routing, session lookup, JSON bodies) and the full browser dance against the fake GitHub.
