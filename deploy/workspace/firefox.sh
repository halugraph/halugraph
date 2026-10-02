#!/bin/sh
# /usr/local/bin/firefox in the halugraph workspace image (deploy/workspace/Dockerfile, spec §13.4): Playwright's
# own Firefox in /opt/ms-playwright, so `firefox --screenshot "$PWD/shot.png" <url>` works in a terminal and an
# agent that looks for a browser on the PATH finds one. The image build replaces the placeholder below with the
# path the image's @playwright/test gives (firefox.executablePath()), and fails when that is missing.
#
# Firefox needs no flag here: its sandbox works without user namespaces (a workspace has none; it keeps its seccomp
# filter), `--screenshot` runs headless by itself (it wants a full path), and anything else takes `--headless`
# (there is no display). Its profile goes into the home, which the user owns, as Firefox requires.
exec '@PLAYWRIGHT_EXECUTABLE@' "$@"
