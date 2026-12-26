#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEST_ROOT="${AGY_PLUGINS_DIR:-$HOME/.gemini/config/plugins}"
DEST_DIR="$DEST_ROOT/codex-controller"

usage() {
  cat <<'EOF'
Usage: ./install.sh [--dest <plugins-dir>]

Install codex-controller as an Antigravity plugin into ~/.gemini/config/plugins/codex-controller
and write a machine-local mcp_config.json pointing to the installed server script.

Options:
  --dest <dir>   Override target plugins directory (default: ~/.gemini/config/plugins)
  -h, --help     Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dest)
      [[ $# -ge 2 ]] || { echo "Error: --dest requires a directory" >&2; exit 1; }
      DEST_ROOT="$2"
      DEST_DIR="$DEST_ROOT/codex-controller"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

mkdir -p "$DEST_DIR"

for item in plugin.json package.json README.md LICENSE rules skills scripts; do
  if [[ -e "$REPO_DIR/$item" ]]; then
    rm -rf "$DEST_DIR/$item"
    cp -a "$REPO_DIR/$item" "$DEST_DIR/$item"
  fi
done

SERVER_ABS="$DEST_DIR/scripts/codex-mcp-server.mjs"
chmod +x "$SERVER_ABS"

cat > "$DEST_DIR/mcp_config.json" <<EOF
{
  "mcpServers": {
    "codex": {
      "command": "node",
      "args": [
        "--no-warnings",
        "$SERVER_ABS"
      ]
    }
  }
}
EOF

echo "Installed codex-controller into: $DEST_DIR"
echo "MCP server entry: $SERVER_ABS"
echo ""
echo "Verify with:"
echo "  node --no-warnings \"$DEST_DIR/scripts/test-mcp.mjs\""
if command -v agy >/dev/null 2>&1; then
  echo ""
  agy plugin list || true
fi
