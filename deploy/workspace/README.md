# deploy/workspace — the workspace image (spec §13.4)

`halugraph-workspace:<version>-<sha7>` is the image of every workspace container (`hlg-ws-<n>`) and every job
container (`hlg-job-<n>-<k>`); its tag is the release name, the `config.version` wsd starts it by (spec §13.9).
`deploy/ornio/release.sh` builds it natively on the host (arm64 on ornio) from a release folder as
`halugraph-workspace:candidate-<release>`, smoke-tests it and only then gives it the release name; it is never
pulled from a registry.

| file | what |
|---|---|
| `Dockerfile` | Ubuntu 24.04 by digest; git, python3 + venv, build-essential, ripgrep …; Node 22 from nodejs.org, checksum-verified per architecture; `claude` and `codex` at pinned versions; `/etc/passwd` and `/etc/group` as symlinks into `/run/halugraph/` (wsd mounts the workspace's own); `ENV DISABLE_AUTOUPDATER=1 NPM_CONFIG_PREFIX=/home/artist/.local PATH=/home/artist/.local/bin:…`; halugraph's `bin/` and `dist/` at `/opt/halugraph` as the last layers |
| `versions.env` | every pin: `UBUNTU_DIGEST`, `NODE_VERSION`, `NODE_SHA256_ARM64`, `NODE_SHA256_X64`, `CLAUDE_CODE_VERSION`, `CODEX_VERSION` — how to find each is in its header |

Build (the build arguments are the lines of `versions.env`; the build checks them against the file and refuses an
`UNSET` pin):

```bash
docker build -f deploy/workspace/Dockerfile \
  $(grep -E '^[A-Z0-9_]+=' deploy/workspace/versions.env | sed 's/^/--build-arg /') \
  -t halugraph-workspace:<version>-<sha7> <release folder>
```

The pins are `UNSET` in the repository until the first deployment fills them in from the host (spec §13.12); a
pin changes only with a release. Nothing in the image needs root at run time: containers run with the user's uid, a
read-only root, every capability dropped and `no-new-privileges` (spec §13.4).

The image cannot be built on a development machine without Docker; `src/cloud/wsd/workspaceImage.test.ts` checks
the files instead (every version comes from `versions.env`, nothing floats, Node is verified, the CLIs are pinned,
the environment and symlinks are there, halugraph is the last layer).
