#!/usr/bin/env bash
# Builds the desktop assistant extension (sdk/mcp/mcpb/manifest.json + the built stdio server and
# its production dependencies) into web/playground/assets/mcp/verse.mcpb. A .mcpb is a zip with
# manifest.json at the root.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
mcp="$here/.."
repo="$(cd "$mcp/../.." && pwd)"
out="$repo/web/playground/assets/mcp/verse.mcpb"
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
(cd "$mcp" && npm run build >/dev/null)
mkdir -p "$stage/server"
cp "$here/manifest.json" "$stage/manifest.json"
cp "$repo/web/playground/assets/site/brand/icon-512.png" "$stage/icon.png"
cp -R "$mcp/dist" "$stage/server/dist"
cp "$mcp/package.json" "$mcp/package-lock.json" "$mcp/LICENSE" "$stage/server/"
(cd "$stage/server" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund >/dev/null && rm -f package-lock.json)
find "$stage" -name '*.d.ts' -delete -o -name '*.map' -delete -o -name '.DS_Store' -delete
mkdir -p "$(dirname "$out")"
rm -f "$out"
(cd "$stage" && zip -qrX9 "$out" manifest.json icon.png server)
echo "built $out ($(wc -c <"$out" | tr -d ' ') bytes)"
