#!/usr/bin/env bash
# Copies the core packages' sources into the Claude Code plugin, which may
# import only files inside its own folder. The copy keeps packages/<pkg>/src
# layout, so relative imports between packages resolve the same in both places.
# CI fails when the committed copy differs from a fresh one.
set -euo pipefail
cd "$(dirname "$0")"
dest=adapter-claude-code/vendor
rm -rf "$dest"
for pkg in context-packet ralph-core; do
  mkdir -p "$dest/$pkg"
  cp -R "$pkg/src" "$dest/$pkg/src"
done
