#!/usr/bin/env bash
# Build and/or install the fork's standalone t3 server on this host.
# Never writes to ~/.t3/userdata. Must run on macOS's bash 3.2.
set -euo pipefail

usage() {
  cat <<'USAGE'
Usage: scripts/fork/install-server.sh [options]
  --archive <path>                Install this prebuilt .tar.gz instead of building.
  --build-only                    Build the archive, print its path on stdout, do not install.
  --target-platform <mac|linux>   Defaults to this host.
  --target-arch <arm64|x64>       Defaults to this host.
  --output-dir <dir>              Defaults to release-cli.
USAGE
}

log() { echo "[install-server] $*" >&2; }
die() { log "$*"; exit 1; }
need_value() { [[ $# -ge 2 && -n "$2" ]] || die "$1 needs a value"; }

case "$(uname -s)" in
  Darwin) host_platform=mac ;;
  Linux) host_platform=linux ;;
  *) die "unsupported OS: $(uname -s)" ;;
esac
case "$(uname -m)" in
  arm64 | aarch64) host_arch=arm64 ;;
  x86_64 | amd64) host_arch=x64 ;;
  *) die "unsupported CPU: $(uname -m)" ;;
esac

archive=""
build_only=0
explicit_target=0
platform="$host_platform"
arch="$host_arch"
output_dir="release-cli"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --archive) need_value "$@"; archive="$2"; shift ;;
    --build-only) build_only=1 ;;
    --target-platform) need_value "$@"; platform="$2"; explicit_target=1; shift ;;
    --target-arch) need_value "$@"; arch="$2"; explicit_target=1; shift ;;
    --output-dir) need_value "$@"; output_dir="$2"; shift ;;
    -h | --help) usage; exit 0 ;;
    *) usage >&2; die "unknown option: $1" ;;
  esac
  shift
done
case "$platform" in mac | linux) ;; *) die "--target-platform must be mac or linux" ;; esac
case "$arch" in arm64 | x64) ;; *) die "--target-arch must be arm64 or x64" ;; esac
[[ -z "$archive" || "$build_only" -eq 0 ]] || die "--archive and --build-only exclude each other"

# An Intel Mac runs the built server on Node from this checkout instead.
from_source=0
if [[ "$platform-$arch" == mac-x64 ]]; then
  if [[ "$host_platform-$host_arch" != mac-x64 || "$explicit_target" -eq 1 ||
    "$build_only" -eq 1 || -n "$archive" ]]; then
    die "no standalone t3 for Intel macOS: Node single-executables segfault there (see .github/workflows/release.yml). Run this script with no options on the Intel Mac."
  fi
  from_source=1
fi
if [[ "$build_only" -eq 0 && "$platform-$arch" != "$host_platform-$host_arch" ]]; then
  die "cannot install a $platform-$arch build on $host_platform-$host_arch; add --build-only"
fi
if [[ -n "$archive" ]]; then
  [[ -f "$archive" ]] || die "no such archive: $archive"
  archive="$(cd "$(dirname "$archive")" && pwd)/$(basename "$archive")"
fi

cd "$(dirname "${BASH_SOURCE[0]}")/../.."
repo_root="$PWD"

load_toolchain() {
  export PATH="$HOME/.cargo/bin:$PATH:/opt/homebrew/bin:/usr/local/bin"
  local env_file="$HOME/.config/vite-plus/env"
  if [[ ! -f "$env_file" ]] && ! command -v vp >/dev/null 2>&1; then
    log "Installing Vite+"
    # Its managed Node matches engines.node, which native executables require.
    curl -fsSL https://vite.plus | VP_NODE_MANAGER=yes bash >&2
  fi
  if [[ -f "$env_file" ]]; then
    # Vite+'s env script is not written for errexit or nounset.
    set +eu
    # shellcheck disable=SC1090
    . "$env_file"
    set -eu
  fi
  command -v vp >/dev/null 2>&1 || die "vp is not on PATH after loading $env_file"
}

build_js() {
  if [[ ! -d node_modules || pnpm-lock.yaml -nt node_modules/.modules.yaml ]]; then
    vp i >&2
  fi
  vp run --filter @t3tools/web build >&2
  vp run --filter t3 build >&2
}

# Leaves the archive path in $archive.
build_archive() {
  load_toolchain
  command -v cargo >/dev/null 2>&1 || die "cargo is missing; install Rust from https://rustup.rs"
  if [[ "$platform" == linux ]] && ! command -v patchelf >/dev/null 2>&1; then
    log "Installing patchelf, which the Linux archive step needs"
    sudo -n apt-get install -y patchelf >&2 ||
      die "patchelf is missing. Run: sudo apt-get install -y patchelf"
  fi

  local version node_platform key triple
  version="$(node -p "require('./apps/server/package.json').version")"
  node_platform="$platform"
  [[ "$platform" != mac ]] || node_platform=darwin
  key="$node_platform-$arch"
  case "$key" in
    darwin-arm64) triple=aarch64-apple-darwin ;;
    linux-x64) triple=x86_64-unknown-linux-gnu ;;
    linux-arm64) triple=aarch64-unknown-linux-gnu ;;
  esac

  log "Building t3 $version for $key"
  build_js

  local manifest=native/resource-monitor/Cargo.toml
  local monitor=native/resource-monitor/target/release/t3-resource-monitor
  # The archive prefers a target-suffixed executable and ships every monitor it finds,
  # so output from an earlier target must go first.
  rm -rf apps/server/dist-exe apps/server/dist/resource-monitor
  if [[ "$platform-$arch" == "$host_platform-$host_arch" ]]; then
    cargo build --locked --release --manifest-path "$manifest" >&2
    node apps/server/scripts/cli.ts build-exe >&2
  else
    if command -v rustup >/dev/null 2>&1; then rustup target add "$triple" >&2; fi
    cargo build --locked --release --manifest-path "$manifest" --target "$triple" >&2
    monitor="native/resource-monitor/target/$triple/release/t3-resource-monitor"
    node apps/server/scripts/cli.ts build-exe --target "$key" >&2
  fi
  mkdir -p "apps/server/dist/resource-monitor/$key"
  cp "$monitor" "apps/server/dist/resource-monitor/$key/t3-resource-monitor"

  node scripts/build-cli-archive.ts --platform "$platform" --arch "$arch" \
    --version "$version" --output-dir "$output_dir" >&2
  archive="$(cd "$output_dir" && pwd)/t3-$version-$key.tar.gz"
  [[ -f "$archive" ]] || die "the build did not write $archive"
  # Travels with the archive, so a host that only installs it records the right commit.
  git rev-parse HEAD >"$archive.commit"
}

# The launcher runs the version in service-state.json, not the one in its unit file.
# `check` refuses unsafe installs before anything changes; `write` selects the version.
service_state() {
  python3 - "$1" "$T3CODE_HOME/runtime/service-state.json" "$version" <<'PY'
import json, os, re, sys

mode, path, version = sys.argv[1:]
try:
    with open(path) as f:
        state = json.load(f)
except FileNotFoundError:
    sys.exit(0)  # The launcher or `t3 service install` creates it.

def numbers(value):
    return [int(part) for part in re.match(r"(\d+)\.(\d+)\.(\d+)", value).groups()]

if (state.get("update") or {}).get("status") == "pending":
    sys.exit("A t3 update is in progress on this host. Let it finish, then run this again.")
if numbers(state["activeVersion"]) > numbers(version):
    sys.exit(
        f"This host runs t3 {state['activeVersion']}, newer than {version}. "
        "Its database may not open in an older version. Sync the fork first."
    )
if mode == "write":
    temp = f"{path}.fork-tmp"
    with open(temp, "w") as f:
        json.dump({"protocol": state["protocol"], "activeVersion": version}, f, indent=2)
        f.write("\n")
        f.flush()
        os.fsync(f.fileno())
    os.replace(temp, path)
PY
}

staging=""
previous=""
version_dir=""
cleanup() {
  # Put the old runtime back if the swap stopped halfway.
  if [[ -n "$previous" && -d "$previous" && ! -e "$version_dir" ]]; then
    mv "$previous" "$version_dir"
  fi
  if [[ -n "$staging" ]]; then rm -rf "$staging"; fi
}
trap cleanup EXIT

# Fills $staging with a standalone Node-launched server outside ~/Desktop (so macOS TCC never blocks launchd).
stage_source_runtime() {
  load_toolchain
  log "Building and staging t3 for $host_platform-$host_arch"
  build_js
  mkdir -p "$staging/app"
  pnpm --filter t3 --prod deploy --legacy "$staging/app" >&2
  cp -R apps/server/dist "$staging/app/dist"
  # `vp`'s own `node` picks a version from the working directory; pin the real binary.
  local node_bin
  node_bin="$(node -p process.execPath)"
  cat >"$staging/t3" <<EOF
#!/bin/sh
DIR="\$(CDPATH= cd -- "\$(dirname -- "\$0")" && pwd)"
exec '$node_bin' "\$DIR/app/dist/bin.mjs" "\$@"
EOF
  chmod 755 "$staging/t3"
}

install_runtime() {
  local versions_dir="$T3CODE_HOME/runtime/versions"
  mkdir -p "$versions_dir" "$BIN_DIR"
  staging="$(mktemp -d "$versions_dir/.fork-staging.XXXXXX")"
  if [[ "$from_source" -eq 1 ]]; then
    # `t3 up` and `t3 service install` download a release unless this directory holds
    # the version, and no release exists for Intel macOS. So the wrapper goes here too.
    stage_source_runtime
  else
    tar -xzf "$archive" -C "$staging" --strip-components=1
  fi

  local reported
  reported="$("$staging/t3" --version)" || die "the new t3 does not run on this host"
  version="$(echo "$reported" | sed -nE 's/^.*v([0-9]+\.[0-9]+\.[0-9]+[^[:space:]]*).*$/\1/p' | head -n 1)"
  [[ -n "$version" ]] || die "cannot read a version from: $reported"
  service_state check

  printf '%s\n' "$version" >"$staging/.install-complete"
  if [[ -n "$archive" && -f "$archive.commit" ]]; then
    cp "$archive.commit" "$staging/.fork-commit"
  else
    git -C "$repo_root" rev-parse HEAD >"$staging/.fork-commit" 2>/dev/null ||
      rm -f "$staging/.fork-commit"
  fi

  version_dir="$versions_dir/$version"
  if [[ -e "$version_dir" ]]; then
    previous="$versions_dir/.fork-previous.$$"
    mv "$version_dir" "$previous"
  fi
  mv "$staging" "$version_dir"
  staging=""
  if [[ -n "$previous" ]]; then rm -rf "$previous"; fi

  # Replace, not rewrite: a symlink here must not redirect the write.
  printf "#!/bin/sh\nexec '%s/t3' \"\$@\"\n" "$version_dir" >"$BIN_DIR/.t3.fork-tmp"
  chmod 755 "$BIN_DIR/.t3.fork-tmp"
  mv -f "$BIN_DIR/.t3.fork-tmp" "$BIN_DIR/t3"
  # launchd starts this copy, and t3 refreshes it only when the version changes.
  local launcher="$T3CODE_HOME/runtime/launcher"
  if [[ "$from_source" -eq 1 && -f "$launcher/t3" ]]; then
    printf "#!/bin/sh\nexec '%s/t3' \"\$@\"\n" "$version_dir" >"$launcher/.t3.fork-tmp"
    chmod 755 "$launcher/.t3.fork-tmp"
    mv -f "$launcher/.t3.fork-tmp" "$launcher/t3"
  fi
  log "Installed t3 $version in $version_dir"
}

UNIT_LABEL="com.t3tools.t3code.service"
PLIST="$HOME/Library/LaunchAgents/$UNIT_LABEL.plist"
TMUX_BIN=/opt/homebrew/bin/tmux

unit_disabled() {
  launchctl print-disabled "gui/$(id -u)" 2>/dev/null |
    grep -E "\"$UNIT_LABEL\" => (disabled|true)" >/dev/null
}

# True on a headless Mac, where t3-gui runs the server in tmux and launchd must not.
# No unit file is needed: jarvis disables the unit before T3's first install.
# The Pro also has a `gui` session, but launchd owns its server.
runs_in_gui_tmux() {
  [[ -x "$TMUX_BIN" ]] || return 1
  "$TMUX_BIN" has-session -t gui 2>/dev/null || return 1
  "$TMUX_BIN" list-windows -t gui -F '#{window_name}' | grep -x t3 >/dev/null || unit_disabled
}

repoint_plist() {
  python3 - "$PLIST" "$version_dir" <<'PY'
import os, plistlib, re, sys

path, version_dir = sys.argv[1:]
with open(path, "rb") as f:
    unit = plistlib.load(f)
unit["ProgramArguments"][0] = f"{version_dir}/t3"
env = unit.get("EnvironmentVariables", {})
if "PATH" in env:
    entries = [
        version_dir if re.search(r"/runtime/versions/[^/]+/?$", entry) else entry
        for entry in env["PATH"].split(":")
    ]
    env["PATH"] = ":".join(dict.fromkeys(entries))
temp = f"{path}.fork-tmp"
with open(temp, "wb") as f:
    plistlib.dump(unit, f)
os.replace(temp, path)
PY
}

# The process that serves port 3773, or nothing.
listening_pid() {
  lsof -nP -tiTCP:3773 -sTCP:LISTEN 2>/dev/null | head -n 1 | grep . ||
    ss -H -ltnp 'sport = :3773' 2>/dev/null | sed -n 's/.*pid=\([0-9]*\).*/\1/p' | head -n 1 ||
    true
}

wait_seconds=25
restarted=1
old_pid=""
restart_service() {
  local unit="$HOME/.config/systemd/user/t3code.service"
  if [[ "$host_platform" == linux ]]; then
    if [[ ! -f "$unit" ]]; then
      log "No t3code.service on this host. Start one with: $BIN_DIR/t3 up"
      restarted=0
      return
    fi
    service_state write
    sed -i "s|^ExecStart=.*|ExecStart=$version_dir/t3 __service-launcher|" "$unit"
    # Set by systemd for logins, but not in every SSH session.
    export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
    systemctl --user daemon-reload
    systemctl --user restart t3code.service
  elif runs_in_gui_tmux; then
    if [[ ! -f "$PLIST" ]]; then
      # First install. `t3 up` would enable and load the unit, which raises a Desktop
      # prompt on the locked screen, so only the files are written and t3-gui starts it.
      # A new service listens on this machine only unless service.env opens the tailnet.
      grep -Eqs '^[[:space:]]*(export[[:space:]]+)?T3CODE_(LAN|HOST)=' "$T3CODE_HOME/service.env" ||
        echo "T3CODE_LAN=true" >>"$T3CODE_HOME/service.env"
      "$BIN_DIR/t3" service install --no-start >&2
    fi
    service_state write
    repoint_plist
    launchctl disable "gui/$(id -u)/$UNIT_LABEL" || true
    # t3-gui may have the window closed already; an open one must close.
    if "$TMUX_BIN" list-windows -t gui -F '#{window_name}' | grep -x t3 >/dev/null; then
      "$TMUX_BIN" kill-window -t gui:t3
    fi
    # t3-gui looks for a missing window only every 20 s.
    wait_seconds=45
  elif unit_disabled; then
    die "$UNIT_LABEL is disabled (managed by t3-gui), but tmux session 'gui' is not running. Start 'gui' tmux rather than re-enabling launchd."
  elif [[ -f "$PLIST" ]]; then
    "$BIN_DIR/t3" service install >&2
    "$BIN_DIR/t3" service restart >&2
    if [[ "$from_source" -eq 1 ]]; then wait_seconds=60; fi
  else
    # A first `service install` listens on this machine only; `up --lan` also opens the tailnet.
    "$BIN_DIR/t3" up --lan --no-connect >&2
    if [[ "$from_source" -eq 1 ]]; then wait_seconds=60; fi
  fi
}

wait_for_server() {
  local url=http://127.0.0.1:3773/.well-known/t3/environment
  local deadline=$((SECONDS + wait_seconds)) body="" pid=""
  while [[ $SECONDS -lt $deadline ]]; do
    # The outgoing server can still answer, and a rebuild keeps its version number, so
    # both the version and the process must be new.
    if body="$(curl -fsS --max-time 3 "$url" 2>/dev/null)" &&
      [[ "$body" == *"\"serverVersion\":\"$version\""* ]] &&
      pid="$(listening_pid)" && [[ -z "$old_pid" || (-n "$pid" && "$pid" != "$old_pid") ]]; then
      echo "t3 $version is running ($(cut -c1-12 "$version_dir/.fork-commit" 2>/dev/null || echo 'unknown commit'))"
      return 0
    fi
    sleep 1
  done
  if [[ -n "$old_pid" && "$(listening_pid)" == "$old_pid" ]]; then
    die "the old server (PID $old_pid) still holds port 3773 after ${wait_seconds}s"
  fi
  die "t3 $version did not answer on $url within ${wait_seconds}s. Log: $T3CODE_HOME/userdata/logs/boot-service.log"
}

[[ -n "$archive" || "$from_source" -eq 1 ]] || build_archive
if [[ "$build_only" -eq 1 ]]; then
  echo "$archive"
  exit 0
fi

T3CODE_HOME="${T3CODE_HOME:-$HOME/.t3}"
BIN_DIR="${T3CODE_INSTALL_BIN_DIR:-$HOME/.local/bin}"
export T3CODE_HOME
version=""
install_runtime
old_pid="$(listening_pid)"
# Not `if restart_service`: that would switch errexit off inside it.
restart_service
if [[ "$restarted" -eq 1 ]]; then wait_for_server; fi
