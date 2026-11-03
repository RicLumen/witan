#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
built_tree=$(mktemp -d)
trap 'rm -rf "$built_tree"' EXIT
# tsc does not delete old outputs. Compare against a fresh tree first so even
# unchanged tracked artifacts that are no longer emitted fail the gate.
npx tsc --outDir "$built_tree/dist"
# Mirror package.json's build script: the commit helper and the
# directory-fsync helper are plain JS that tsc does not emit, so they
# are copied alongside the build.
cp src/auth/commit-helper.mjs "$built_tree/dist/auth/commit-helper.mjs"
cp src/persistence/fsync-dir.mjs "$built_tree/dist/persistence/fsync-dir.mjs"
diff -r "$built_tree/dist" dist
# Then ensure that complete build agrees with the committed release artifacts.
git diff --exit-code HEAD -- dist/
test -z "$(git ls-files --others -- dist/)"
