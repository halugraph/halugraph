# halugraph-workspace:<version>-<sha7> (the release name) — the image of every workspace and job container (spec §13.4, §13.8).
#
# Built natively on the host (arm64 on ornio) by deploy/ornio/release.sh from a release folder (bin/ dist/ deploy/
# package.json), never pulled from a registry. Every version comes from deploy/workspace/versions.env, passed as
# build arguments and checked against that file inside the build:
#
#   docker build -f deploy/workspace/Dockerfile \
#     $(grep -E '^[A-Z0-9_]+=' deploy/workspace/versions.env | sed 's/^/--build-arg /') -t halugraph-workspace:<release> .
#
# Layers go from the slowest-changing to the fastest: system packages, Node, the agent CLIs, then halugraph last
# (a release-only rebuild is under a minute). /etc/passwd and /etc/group are symlinks into /run/halugraph/, where
# wsd mounts the workspace's own (root, nobody, artist with the workspace uid). The container runs with a
# read-only root, every capability dropped and no-new-privileges; nothing here needs root at run time.

ARG UBUNTU_DIGEST
FROM ubuntu@${UBUNTU_DIGEST}

ARG UBUNTU_DIGEST
ARG NODE_VERSION
ARG NODE_SHA256_ARM64
ARG NODE_SHA256_X64
ARG CLAUDE_CODE_VERSION
ARG CODEX_VERSION
ARG OPENCODE_VERSION
ARG PLAYWRIGHT_VERSION
ARG CLAUDE_PLUGINS_OFFICIAL_COMMIT
ARG CLAUDE_AGENT_SKILLS_COMMIT

SHELL ["/bin/bash", "-euo", "pipefail", "-c"]

# the pins must be given, filled in, and the ones in versions.env
COPY deploy/workspace/versions.env /usr/local/share/halugraph/versions.env
RUN while IFS='=' read -r key value; do \
      [[ "$key" =~ ^[A-Z0-9_]+$ ]] || continue; \
      given="${!key:-}"; \
      if [[ -z "$given" || "$given" == UNSET || "$value" == UNSET ]]; then echo "versions.env: $key is not pinned (see the file's header)" >&2; exit 1; fi; \
      if [[ "$given" != "$value" ]]; then echo "versions.env: $key=$value, but the build got $given" >&2; exit 1; fi; \
    done < /usr/local/share/halugraph/versions.env

# system packages (Ubuntu 24.04 by digest)
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl xz-utils git openssh-client python3 python3-venv python3-pip build-essential ripgrep \
      bash less nano vim-tiny procps unzip zip file jq locales tzdata \
 && rm -rf /var/lib/apt/lists/*

# Node 22 from nodejs.org, checksum-verified per architecture
RUN case "$(dpkg --print-architecture)" in \
      arm64) arch=arm64; sum="$NODE_SHA256_ARM64" ;; \
      amd64) arch=x64; sum="$NODE_SHA256_X64" ;; \
      *) echo "unsupported architecture $(dpkg --print-architecture)" >&2; exit 1 ;; \
    esac \
 && file="node-v${NODE_VERSION}-linux-${arch}.tar.xz" \
 && curl -fsSL --proto '=https' --tlsv1.2 -o "/tmp/$file" "https://nodejs.org/dist/v${NODE_VERSION}/$file" \
 && echo "$sum  /tmp/$file" | sha256sum -c - \
 && tar -xJf "/tmp/$file" -C /usr/local --strip-components=1 --no-same-owner \
 && rm -f "/tmp/$file" /usr/local/CHANGELOG.md /usr/local/LICENSE /usr/local/README.md \
 && node --version | grep -qx "v${NODE_VERSION}"

# the agent CLIs at pinned versions, into the image's own prefix (the user's `npm i -g` goes to ~/.local). OpenCode is
# the npm package opencode-ai: its install script must run (it puts the platform's native binary in place; without it
# `opencode` is a placeholder that cannot start), and its version check runs with a throw-away HOME, so the probe
# leaves nothing in the build's own home (spec §13.4)
RUN npm install --global --prefix /usr/local --no-audit --no-fund \
      "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "@openai/codex@${CODEX_VERSION}" "opencode-ai@${OPENCODE_VERSION}" \
 && npm cache clean --force \
 && claude --version && codex --version \
 && probe_home="$(mktemp -d)" \
 && HOME="$probe_home" opencode --version | grep -qx "${OPENCODE_VERSION}" \
 && rm -rf "$probe_home"

# Playwright at a pinned version with Chromium, Firefox and WebKit and the system libraries they need (install-deps
# runs apt-get), so agents and users can test the apps they build: shared read-only by every workspace, never in a
# user's volume. A project uses them with @playwright/test at the same version (HALUGRAPH_PLAYWRIGHT_VERSION).
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright \
    HALUGRAPH_PLAYWRIGHT_VERSION=${PLAYWRIGHT_VERSION}
RUN npm install --global --prefix /usr/local --no-audit --no-fund "@playwright/test@${PLAYWRIGHT_VERSION}" \
 && playwright install --with-deps chromium firefox webkit \
 && rm -rf /var/lib/apt/lists/* \
 && npm cache clean --force \
 && chmod -R a+rX "$PLAYWRIGHT_BROWSERS_PATH" \
 && playwright --version | grep -qx "Version ${PLAYWRIGHT_VERSION}"

COPY deploy/workspace/playwright-check.cjs /usr/local/share/halugraph/playwright-check.cjs

# `chromium` and `firefox` on the PATH, so an agent that looks for a browser finds one (one looked with `which
# chromium` and `ls ~/.cache/ms-playwright` and concluded there was none): small sh wrappers (chromium.sh, firefox.sh)
# that exec Playwright's own browsers, whose paths the @playwright/test above gives at build time; the build fails
# when one is missing. The chromium wrapper adds --no-sandbox: a workspace has no user namespaces (doctor: `unshare
# -U` fails), so Chromium's own sandbox cannot start; the container is the sandbox (Playwright launches it the same
# way). Firefox needs no flag. Nothing links ~/.cache/ms-playwright (Playwright's default folder) to these browsers:
# nothing here writes into the home, and another Playwright version pointed there still downloads its own browsers.
# Every check in the loop exits by itself: bash ignores -e in a loop on the left of `&&`.
COPY deploy/workspace/chromium.sh /usr/local/bin/chromium
COPY deploy/workspace/firefox.sh /usr/local/bin/firefox
RUN for browser in chromium firefox; do \
      exe="$(node -e "process.stdout.write(require('/usr/local/lib/node_modules/@playwright/test').${browser}.executablePath())")"; \
      if [[ "$exe" != "$PLAYWRIGHT_BROWSERS_PATH"/* || ! "$exe" =~ ^[A-Za-z0-9._/-]+$ || ! -x "$exe" ]]; then \
        echo "Playwright's $browser is not an executable in $PLAYWRIGHT_BROWSERS_PATH: '$exe'" >&2; exit 1; \
      fi; \
      sed -i "s|@PLAYWRIGHT_EXECUTABLE@|$exe|" "/usr/local/bin/$browser" \
        && grep -qF "exec '$exe'" "/usr/local/bin/$browser" \
        && chown root:root "/usr/local/bin/$browser" \
        && chmod 0755 "/usr/local/bin/$browser" \
        || { echo "the $browser wrapper does not exec '$exe'" >&2; exit 1; }; \
    done \
 && chromium --version \
 && firefox --version

# Claude Code's plugins, pinned, in a read-only seed (spec §13.4 (plugins)): /opt/claude-plugins holds the two
# marketplaces the project template turns plugins on from (templates/claude-plugins-catalog.json) at the commits
# CLAUDE_PLUGINS_OFFICIAL_COMMIT and CLAUDE_AGENT_SKILLS_COMMIT, as partial, sparse clones of the catalogue's
# "imagePaths" only (frontend-design; the Apache-2.0 example skills without canvas-design's fonts, theme-factory's
# showcase PDF and web-artifacts-builder's shadcn archive), with the catalogue's plugins installed into it.
# claude-plugins-seed.sh builds it with the image's own claude (`claude plugin marketplace add --sparse .claude-plugin`
# is the only way to the reserved names: of the default branch's tip it downloads only the manifest and the root's
# files, and the step stops on anything more; the pin's allowlisted files come from a partial fetch of the pin — no
# proprietary byte is ever downloaded), every call with the step's own DISABLE_AUTOUPDATER=1,
# CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 and the official autoinstall off, and ends with
# claude-plugins-check.cjs --seed-only: the build fails on any copied file whose licence is not Apache-2.0 or MIT (but
# anthropics/skills' .claude-plugin/marketplace.json, which has none and Claude Code needs to register the marketplace:
# the check's exemption by name; the owner accepted the exemption on 2026-10-09), an excluded path or blob, a HEAD off
# its pin, a cache folder of another name, a left-out skill's empty folder missing.
# It also gives /etc/skel the seed's registry with "autoUpdate": false, so a new home's first session loads the
# plugins. Both pins "none": no seed (versions.env), and the ENV stays harmless. The ENV comes after the RUN: the
# build's own claude must not take the seed it is building for a seed. release.sh's smoke runs the check again, with
# two real `claude -p` sessions against a local stub.
COPY templates/claude-plugins-catalog.json /usr/local/share/halugraph/claude-plugins-catalog.json
COPY deploy/workspace/claude-plugins-check.cjs /usr/local/share/halugraph/claude-plugins-check.cjs
COPY deploy/workspace/claude-plugins-seed.sh /usr/local/share/halugraph/claude-plugins-seed.sh
RUN bash /usr/local/share/halugraph/claude-plugins-seed.sh /opt/claude-plugins /etc/skel \
      /usr/local/share/halugraph/claude-plugins-catalog.json \
      "$CLAUDE_PLUGINS_OFFICIAL_COMMIT" "$CLAUDE_AGENT_SKILLS_COMMIT"
ENV CLAUDE_CODE_PLUGIN_SEED_DIR=/opt/claude-plugins \
    CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL=1

# Codex's system settings (spec §13.4): no background daemon — it would run a copy of Codex kept in the user's home, so
# this image's pinned version would not reach a home that ran an older one —, and skills with their descriptions
COPY deploy/workspace/codex-config.toml /etc/codex/config.toml
RUN chmod 0755 /etc/codex && chmod 0644 /etc/codex/config.toml

# accounts come from the workspace's run folder (wsd writes them; spec §13.4)
RUN ln -sf /run/halugraph/passwd /etc/passwd \
 && ln -sf /run/halugraph/group /etc/group

# OPENCODE_DISABLE_AUTOUPDATE: OpenCode's update check runs at every start and shows update notices. The image's pinned
# OpenCode would not update itself (it finds no opencode-ai under the user's npm prefix), but one the user installs
# with `npm i -g` into ~/.local would (spec §13.4)
ENV DISABLE_AUTOUPDATER=1 \
    OPENCODE_DISABLE_AUTOUPDATE=1 \
    NPM_CONFIG_PREFIX=/home/artist/.local \
    PATH=/home/artist/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    HOME=/home/artist \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8

# halugraph last: its bin/, dist/ and the project template (a release-only rebuild touches only these layers);
# `halugraph init` — the supervisor's "New project" — finds templates/project above dist/server
COPY package.json /opt/halugraph/package.json
COPY bin/ /opt/halugraph/bin/
COPY dist/ /opt/halugraph/dist/
COPY templates/project/ /opt/halugraph/templates/project/
RUN chmod -R a+rX,go-w /opt/halugraph \
 && ln -sf /opt/halugraph/bin/halugraph.js /usr/local/bin/halugraph \
 && ln -sf /opt/halugraph/bin/halugraph-cloud.js /usr/local/bin/halugraph-cloud

WORKDIR /home/artist
