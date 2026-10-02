#!/bin/sh
# /usr/local/bin/chromium in the halugraph workspace image (deploy/workspace/Dockerfile, spec §13.4): Playwright's
# own Chromium in /opt/ms-playwright, so `chromium --headless --screenshot=shot.png <url>` works in a terminal and an
# agent that looks for a browser on the PATH finds one. The image build replaces the placeholder below with the
# path the image's @playwright/test gives (chromium.executablePath()), and fails when that is missing.
#
# --no-sandbox: a workspace has no user namespaces (halugraph-cloud doctor checks that `unshare -U` fails), so
# Chromium's own sandbox cannot start and Chromium would refuse to run; the container (read-only root, every
# capability dropped, no-new-privileges, Docker's seccomp profile) is the sandbox. Playwright launches Chromium the
# same way.
exec '@PLAYWRIGHT_EXECUTABLE@' --no-sandbox "$@"
