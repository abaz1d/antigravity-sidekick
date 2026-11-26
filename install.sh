#!/usr/bin/env bash
set -euo pipefail

# Sidekick one-command installer for macOS and Linux.
# Works either from an existing local checkout (anywhere on disk) or via curl | bash.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || pwd)"
INSTALL_DIR="${SIDEKICK_DIR:-${HOME}/.local/share/sidekick}"
DEFAULT_REPO_URL="https://github.com/abaz1d/antigravity-sidekick.git"
REPO_URL="${SIDEKICK_REPO:-$DEFAULT_REPO_URL}"

find_node26() {
  local candidates=("$(command -v node 2>/dev/null || true)" /opt/homebrew/bin/node /opt/homebrew/opt/node@26/bin/node /home/linuxbrew/.linuxbrew/bin/node /usr/local/bin/node /usr/bin/node)
  for dir in "${HOME}/.local/share/mise/installs/node"/* "${HOME}/.nvm/versions/node"/*; do
    [ -x "${dir}/bin/node" ] && candidates+=("${dir}/bin/node")
  done
  for bin in "${candidates[@]}"; do
    [ -x "$bin" ] || continue
    local major
    major="$("$bin" -p 'parseInt(process.versions.node, 10)' 2>/dev/null || echo 0)"
    if [ "$major" -ge 26 ] 2>/dev/null; then
      printf '%s\n' "$bin"
      return 0
    fi
  done
  if command -v mise >/dev/null 2>&1; then
    local mise_node
    mise_node="$(mise exec --cd "${TARGET_DIR:-$SCRIPT_DIR}" -- which node 2>/dev/null || true)"
    if [ -n "$mise_node" ] && [ -x "$mise_node" ]; then
      local major
      major="$("$mise_node" -p 'parseInt(process.versions.node, 10)' 2>/dev/null || echo 0)"
      if [ "$major" -ge 26 ] 2>/dev/null; then
        printf '%s\n' "$mise_node"
        return 0
      fi
    fi
  fi
  return 1
}

if [ -f "${SCRIPT_DIR}/plugin.json" ] && [ -f "${SCRIPT_DIR}/scripts/install.mjs" ]; then
  TARGET_DIR="$SCRIPT_DIR"
else
  if [ -z "$REPO_URL" ]; then
    echo "Error: Run this script inside a Sidekick checkout, or set SIDEKICK_REPO=<git-url>." >&2
    exit 1
  fi
  command -v git >/dev/null 2>&1 || { echo "Error: git is required." >&2; exit 1; }
  if [ -d "${INSTALL_DIR}/.git" ]; then
    git -C "$INSTALL_DIR" pull --ff-only
  else
    mkdir -p "$(dirname "$INSTALL_DIR")"
    git clone "$REPO_URL" "$INSTALL_DIR"
  fi
  TARGET_DIR="$INSTALL_DIR"
fi

NODE_BIN="$(find_node26 || true)"
if [ -z "$NODE_BIN" ]; then
  echo "Error: Node.js 26+ is required. Install Node.js 26+ from https://nodejs.org or via mise." >&2
  exit 1
fi

exec "$NODE_BIN" "${TARGET_DIR}/scripts/install.mjs" "$@"
