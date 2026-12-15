#!/usr/bin/env bash
set -euo pipefail

# Sidekick zero-prerequisite one-command installer for macOS and Linux.
# Works from an existing local checkout or via curl | bash (even without git, Node.js, or npm).

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || pwd)"
INSTALL_DIR="${SIDEKICK_DIR:-${HOME}/.local/share/sidekick}"
DEFAULT_REPO_URL="https://github.com/abaz1d/antigravity-sidekick.git"
REPO_URL="${SIDEKICK_REPO:-$DEFAULT_REPO_URL}"
TMP_WORK=""

cleanup() {
  [ -n "$TMP_WORK" ] && rm -rf "$TMP_WORK"
}
trap cleanup EXIT

detect_target() {
  local os arch
  case "$(uname -s)" in
    Darwin) os="darwin" ;;
    Linux) os="linux" ;;
    *) return 1 ;;
  esac
  case "$(uname -m)" in
    arm64|aarch64) arch="arm64" ;;
    x86_64|amd64) arch="x64" ;;
    *) return 1 ;;
  esac
  printf '%s-%s\n' "$os" "$arch"
}

probe_node22() {
  local bin="$1"
  [ -x "$bin" ] || return 1
  local major
  major="$("$bin" -p 'parseInt(process.versions.node, 10)' 2>/dev/null || echo 0)"
  [ "$major" -ge 22 ] 2>/dev/null
}

find_npm() {
  local node_bin="$1"
  local node_dir
  node_dir="$(dirname "$node_bin")"
  if [ -x "${node_dir}/npm" ]; then
    printf '%s\n' "${node_dir}/npm"
    return 0
  fi
  command -v npm 2>/dev/null && return 0
  for p in /opt/homebrew/bin/npm /usr/local/bin/npm /usr/bin/npm; do
    [ -x "$p" ] && printf '%s\n' "$p" && return 0
  done
  return 1
}

find_node22() {
  local target_dir="${1:-$SCRIPT_DIR}"
  local need_npm="${2:-0}"
  local candidates=(
    "${target_dir}/.runtime/node/bin/node"
    "${target_dir}/.runtime/node"
    "$(command -v node 2>/dev/null || true)"
    /opt/homebrew/bin/node
    /opt/homebrew/opt/node@24/bin/node
    /opt/homebrew/opt/node@22/bin/node
    /home/linuxbrew/.linuxbrew/bin/node
    /usr/local/bin/node
    /usr/bin/node
    "${HOME}/.volta/bin/node"
  )
  for dir in \
    "${HOME}/.local/share/mise/installs/node"/* \
    "${HOME}/.nvm/versions/node"/* \
    "${HOME}/.local/share/fnm/node-versions"/*/installation \
    "${HOME}/.asdf/installs/nodejs"/*; do
    [ -x "${dir}/bin/node" ] && candidates+=("${dir}/bin/node")
  done
  for bin in "${candidates[@]}"; do
    probe_node22 "$bin" || continue
    if [ "$need_npm" = "1" ]; then
      find_npm "$bin" >/dev/null || continue
    fi
    printf '%s\n' "$bin"
    return 0
  done
  if command -v mise >/dev/null 2>&1; then
    local mise_node
    mise_node="$(mise exec --cd "$target_dir" -- which node 2>/dev/null || true)"
    if [ -n "$mise_node" ] && probe_node22 "$mise_node"; then
      if [ "$need_npm" != "1" ] || find_npm "$mise_node" >/dev/null; then
        printf '%s\n' "$mise_node"
        return 0
      fi
    fi
  fi
  if [ "$need_npm" != "1" ]; then
    for app_bin in \
      "/Applications/Antigravity.app/Contents/MacOS/Antigravity" \
      "/Applications/Antigravity IDE.app/Contents/MacOS/Antigravity IDE" \
      /usr/share/antigravity/antigravity \
      /opt/antigravity/antigravity; do
      [ -x "$app_bin" ] || continue
      local major
      major="$(ELECTRON_RUN_AS_NODE=1 "$app_bin" -p 'parseInt(process.versions.node, 10)' 2>/dev/null || echo 0)"
      if [ "$major" -ge 22 ] 2>/dev/null; then
        export ELECTRON_RUN_AS_NODE=1
        printf '%s\n' "$app_bin"
        return 0
      fi
    done
  fi
  return 1
}

sha256_of() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    return 1
  fi
}

verify_release() {
  local file="$1" sums="$2" name="$3" expected actual
  expected="$(awk -v n="$name" '$2 == n || $2 == "*" n { print $1; exit }' "$sums")"
  actual="$(sha256_of "$file" || true)"
  if [ -z "$expected" ] || [ "$actual" != "$expected" ]; then
    echo "Error: SHA256 verification failed for ${name}; nothing was installed." >&2
    exit 1
  fi
}

install_portable_node() {
  local target_dir="$1"
  local platform_arch sums_url line expected_sha tarball_name tarball_url dl_dir sha_actual
  platform_arch="$(detect_target)" || {
    echo "Error: Unsupported OS/architecture for automatic Node.js download." >&2
    return 1
  }
  command -v curl >/dev/null 2>&1 && command -v tar >/dev/null 2>&1 || {
    echo "Error: curl and tar are required to download portable Node.js." >&2
    return 1
  }

  sums_url="https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt"
  line="$(curl -fsSL "$sums_url" | grep -E "  node-v22\.[0-9.]+-${platform_arch}\.tar\.gz$" | head -n 1 || true)"
  if [ -z "$line" ]; then
    echo "Error: Could not resolve portable Node.js v22 package for ${platform_arch}." >&2
    return 1
  fi
  expected_sha="$(printf '%s\n' "$line" | awk '{print $1}')"
  tarball_name="$(printf '%s\n' "$line" | awk '{print $2}')"
  tarball_url="https://nodejs.org/dist/latest-v22.x/${tarball_name}"

  dl_dir="$(mktemp -d)"
  echo "Downloading portable Node.js (${tarball_name})..." >&2
  curl -fsSL "$tarball_url" -o "${dl_dir}/${tarball_name}"

  if ! command -v shasum >/dev/null 2>&1 && ! command -v sha256sum >/dev/null 2>&1; then
    rm -rf "$dl_dir"
    echo "Error: shasum or sha256sum is required to verify portable Node.js download." >&2
    return 1
  fi
  sha_actual="$(sha256_of "${dl_dir}/${tarball_name}" || true)"
  if [ "$sha_actual" != "$expected_sha" ]; then
    rm -rf "$dl_dir"
    echo "Error: SHA256 checksum mismatch for ${tarball_name}." >&2
    return 1
  fi

  rm -rf "${target_dir}/.runtime/node"
  mkdir -p "${target_dir}/.runtime/node"
  tar -xzf "${dl_dir}/${tarball_name}" -C "${target_dir}/.runtime/node" --strip-components=1
  rm -rf "$dl_dir"
  printf '%s\n' "${target_dir}/.runtime/node/bin/node"
}

if [ -f "${SCRIPT_DIR}/plugin.json" ] && [ -f "${SCRIPT_DIR}/scripts/install.mjs" ]; then
  TARGET_DIR="$SCRIPT_DIR"
else
  if [ -z "$REPO_URL" ]; then
    echo "Error: Run this script inside a Sidekick checkout, or set SIDEKICK_REPO=<git-url>." >&2
    exit 1
  fi
  TMP_WORK="$(mktemp -d)"
  REPO_BASE="${REPO_URL%.git}"
  INSTALLED_FROM_RELEASE=0
  PLATFORM_ARCH="$(detect_target || true)"

  if [ -n "$PLATFORM_ARCH" ] && command -v curl >/dev/null 2>&1 && command -v tar >/dev/null 2>&1; then
    RELEASE_URL="${REPO_BASE}/releases/latest/download/sidekick-${PLATFORM_ARCH}.tar.gz"
    if curl -fsSL "$RELEASE_URL" -o "${TMP_WORK}/release.tar.gz" 2>/dev/null; then
      if curl -fsSL "${REPO_BASE}/releases/latest/download/SHA256SUMS" -o "${TMP_WORK}/SHA256SUMS" 2>/dev/null; then
        verify_release "${TMP_WORK}/release.tar.gz" "${TMP_WORK}/SHA256SUMS" "sidekick-${PLATFORM_ARCH}.tar.gz"
        echo "Installing prebuilt Sidekick bundle (${PLATFORM_ARCH})..." >&2
        mkdir -p "$INSTALL_DIR"
        tar -xzf "${TMP_WORK}/release.tar.gz" -C "$INSTALL_DIR"
        [ -f "${INSTALL_DIR}/dist/app.html" ] && touch "${INSTALL_DIR}/dist/app.html"
        INSTALLED_FROM_RELEASE=1
      else
        echo "This release has no SHA256SUMS to verify it; installing from source instead." >&2
      fi
    fi
  fi

  if [ "$INSTALLED_FROM_RELEASE" = "0" ]; then
    # git clone needs an empty folder, so an earlier bundle install is updated from the source archive instead
    if command -v git >/dev/null 2>&1 && { [ -d "${INSTALL_DIR}/.git" ] || [ -z "$(ls -A "$INSTALL_DIR" 2>/dev/null)" ]; }; then
      if [ -d "${INSTALL_DIR}/.git" ]; then
        git -C "$INSTALL_DIR" pull --ff-only
      else
        mkdir -p "$(dirname "$INSTALL_DIR")"
        git clone "$REPO_URL" "$INSTALL_DIR"
      fi
    elif command -v curl >/dev/null 2>&1 && command -v tar >/dev/null 2>&1; then
      TAR_URL="${REPO_BASE}/archive/refs/heads/main.tar.gz"
      curl -fsSL "$TAR_URL" -o "${TMP_WORK}/main.tar.gz"
      mkdir -p "${TMP_WORK}/src" "$INSTALL_DIR"
      tar -xzf "${TMP_WORK}/main.tar.gz" -C "${TMP_WORK}/src" --strip-components=1
      cp -R "${TMP_WORK}/src/." "$INSTALL_DIR/"
    else
      echo "Error: git or curl + tar is required." >&2
      exit 1
    fi
  fi
  TARGET_DIR="$INSTALL_DIR"
fi

NEED_NPM=0
if [ ! -d "${TARGET_DIR}/node_modules/@modelcontextprotocol/sdk" ]; then
  NEED_NPM=1
fi

NODE_BIN="$(find_node22 "$TARGET_DIR" "$NEED_NPM" || true)"
if [ -z "$NODE_BIN" ]; then
  NODE_BIN="$(install_portable_node "$TARGET_DIR")"
fi

exec "$NODE_BIN" "${TARGET_DIR}/scripts/install.mjs" "$@"
