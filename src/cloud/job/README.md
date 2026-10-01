# src/cloud/job — push, pull and import jobs (M7, spec §13.8)

`halugraph-cloud job` runs one push, pull or import of one GitHub repository and exits. In production it is a job
container `hlg-job-<n>-<k>` that `wsd` creates for exactly that job (nobody, no volume, a 4 GiB tmpfs at `/work`,
removed afterwards); with the process backend it is a child process with `--work-dir <temp folder>`. Its whole
input is stdin and its whole output stdout — nothing in its environment, arguments or a file on the host.

```
stdin   {"token","gitUrl","repo","branch","kind"[,"insecureHttp"]}\n   then, for push, the bundle until EOF
stdout  {"ok",…}\n                                                     then, for pull / import, bundleBytes bytes
```

| kind | git commands (in `<work>`) | result |
|---|---|---|
| push | `git init --bare r.git`; `git fetch in.bundle refs/heads/<b>:refs/heads/<b>`; `git fsck --strict`; `git ls-remote <url> refs/heads/<b>`; `git push --porcelain <url> refs/heads/<b>:refs/heads/<b>` | `{ok, old, new}` or `{ok:false, rejected:true, code:'rejected', old}` — never a force push |
| pull | `git init --bare r.git`; `git fetch <url> refs/heads/<b>:refs/heads/<b>`; `git bundle create out.bundle refs/heads/<b>` | `{ok, new, branch, bundleBytes}` + the bundle |
| import | the same; `branch: ""` means the default branch (`git ls-remote --symref <url> HEAD`) | the same |

Every git runs with an environment built from nothing but `PATH` (`HOME=/nonexistent`, `GIT_CONFIG_NOSYSTEM=1`,
`GIT_CONFIG_GLOBAL=/dev/null`, `GIT_TERMINAL_PROMPT=0`, `LC_ALL=C`) and `-c core.hooksPath=/dev/null -c
protocol.allow=never -c protocol.https.allow=always -c credential.helper= -c http.followRedirects=initial -c
transfer.fsckObjects=true` (`protocol.http.allow=always` only with `insecureHttp`, the process backend against the
fake GitHub; `protocol.file.allow=always` only for the one fetch from the bundle file). The token reaches only the
gits that talk to GitHub, as `GIT_CONFIG_COUNT=1`, `GIT_CONFIG_KEY_0=http.<gitUrl>/.extraheader`,
`GIT_CONFIG_VALUE_0=AUTHORIZATION: basic <base64(x-access-token:TOKEN)>`. Error messages are scrubbed of the token.
`r.git`, `in.bundle` and `out.bundle` must not exist in the work folder at the start (a fresh tmpfs or temp folder).

`git fsck --strict` after the bundle fetch is needed because git before 2.47 (Ubuntu 24.04 ships 2.43) does not
apply `transfer.fsckObjects` to bundles.

## Modules

| file | what |
|---|---|
| `protocol.ts` | `JobWireRequest` / `JobWireResult`, `parseJobRequest` (strict: kind, https origin, owner/repo, branch rules, token shape), `parseJobResult` (untrusted: shas, codes and sizes checked, messages cleaned), `readLine`, `takeBytes`, `writeJobInput`, `readJobOutput`, `MAX_BUNDLE_BYTES` (2 GiB) |
| `job.ts` | `runJob(argv, io?)` (the runner above), `gitSafetyConfig`, `gitBaseEnv`, `gitTokenEnv`, `parsePushPorcelain`, `remoteSha` |
| `testGit.ts` | test-only: `makeGitWorld()` — a temp folder, git with a clean configuration, bare "GitHub" repositories behind `../testing/fakeGitHttp.ts`, source repositories and bundles. Never run `world.git(…)` against `world.url` (execFileSync would block the in-process server); use an async git |

## Testing

```bash
npx vitest run src/cloud/job src/cloud/wsd/jobs.test.ts
```

Real git in temporary folders against the fake smart HTTP server: new branch, fast-forward, up to date, rejected,
nested and unicode branch names, pull, import of the default branch, revoked / foreign / missing repository tokens,
broken bundles and a bundle with a corrupt object, malformed requests, a work folder with a repository in it, and two
mutation-checked hostility tests: a source repository whose `.git/config` sets `credential.helper=!tee`,
`http.proxy`, `url.*.insteadOf`, `core.askPass` and a `pre-push` hook; and a job environment with a hostile HOME,
global and system config (`init.templateDir` with hooks), `GIT_CONFIG_COUNT`, proxies, `GIT_TRACE_CURL`, askpass —
a git wrapper first on PATH records every git's arguments and environment: the token is never an argument and is
in the environment only of `ls-remote`, `push` and the fetch from GitHub.
