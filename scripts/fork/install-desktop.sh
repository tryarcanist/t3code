#!/usr/bin/env bash
# Build the fork's macOS arm64 desktop app, and optionally swap it into /Applications.
set -euo pipefail

usage() {
  cat <<'USAGE'
Usage: scripts/fork/install-desktop.sh [--stage-only | --swap --yes]
  --stage-only  Build and check the app, leave /Applications alone (default).
  --swap        Also replace the installed app. Quits it and restarts running threads.
  --yes         Confirms --swap.
USAGE
}

log() { echo "[install-desktop] $*" >&2; }
die() { log "$*"; exit 1; }

swap=0
stage_only=0
yes=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --stage-only) stage_only=1 ;;
    --swap) swap=1 ;;
    --yes) yes=1 ;;
    -h | --help) usage; exit 0 ;;
    *) usage >&2; die "unknown option: $1" ;;
  esac
  shift
done
[[ "$swap" -eq 0 || "$stage_only" -eq 0 ]] || die "--swap and --stage-only exclude each other"
[[ "$swap" -eq 0 || "$yes" -eq 1 ]] ||
  die "--swap quits the app and restarts running threads. Confirm with Josiah, then add --yes."
[[ "$(uname -s)-$(uname -m)" == Darwin-arm64 ]] || die "needs an Apple Silicon Mac"

cd "$(dirname "${BASH_SOURCE[0]}")/../.."

APP_NAME="T3 Code (Fork)"
LEGACY_APP_NAME="T3 Code (Beta)"
BUILT="$PWD/release/mac-arm64/$APP_NAME.app"
INSTALLED="/Applications/$APP_NAME.app"
LEGACY_INSTALLED="/Applications/$LEGACY_APP_NAME.app"

export PATH="$HOME/.cargo/bin:$PATH:/opt/homebrew/bin:/usr/local/bin"
env_file="$HOME/.config/vite-plus/env"
if [[ ! -f "$env_file" ]] && ! command -v vp >/dev/null 2>&1; then
  log "Installing Vite+"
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
if [[ ! -d node_modules || pnpm-lock.yaml -nt node_modules/.modules.yaml ]]; then
  vp i
fi

# Either variable makes the build emit app-update.yml, and the stock app would then
# replace the fork build.
unset T3CODE_DESKTOP_UPDATE_REPOSITORY GITHUB_REPOSITORY
# A failed build must not leave an older app to be swapped in.
rm -rf "$BUILT"
vp run dist:desktop:artifact --platform mac --target dir --arch arm64

[[ -d "$BUILT" ]] || die "the build did not write $BUILT"
[[ ! -e "$BUILT/Contents/Resources/app-update.yml" ]] ||
  die "the build has app-update.yml, so stock auto-update could overwrite it. Not installing."
log "Staged $BUILT"

if [[ "$swap" -eq 0 ]]; then
  log "Installed app unchanged. To replace it: scripts/fork/install-desktop.sh --swap --yes"
  exit 0
fi

# Copy first: the app is down only for the renames below.
incoming="/Applications/.$APP_NAME.fork-incoming.app"
previous="/Applications/.$APP_NAME.fork-previous.app"
legacy_previous="/Applications/.$LEGACY_APP_NAME.fork-previous.app"
cleanup() {
  if [[ -d "$previous" && ! -e "$INSTALLED" ]]; then mv "$previous" "$INSTALLED"; fi
  if [[ -d "$legacy_previous" && ! -e "$INSTALLED" && ! -e "$LEGACY_INSTALLED" ]]; then
    mv "$legacy_previous" "$LEGACY_INSTALLED"
  fi
  rm -rf "$incoming"
}
trap cleanup EXIT
rm -rf "$incoming"
ditto "$BUILT" "$incoming"

is_running() { [[ "$(osascript -e "application \"$1\" is running")" == true ]]; }
for running_name in "$APP_NAME" "$LEGACY_APP_NAME"; do
  if is_running "$running_name"; then
    log "Quitting $running_name"
    osascript -e "tell application \"$running_name\" to quit"
    for _ in $(seq 30); do
      is_running "$running_name" || break
      sleep 1
    done
    if is_running "$running_name"; then die "$running_name did not quit within 30s. Nothing was replaced."; fi
  fi
done

# Set any existing app aside before Homebrew can delete it, so a failure can restore it.
if [[ -e "$INSTALLED" ]]; then
  rm -rf "$previous"
  mv "$INSTALLED" "$previous"
fi
if [[ -e "$LEGACY_INSTALLED" ]]; then
  rm -rf "$legacy_previous"
  mv "$LEGACY_INSTALLED" "$legacy_previous"
fi
if command -v brew >/dev/null 2>&1 && brew list --cask t3-code >/dev/null 2>&1; then
  # Homebrew would put the stock app back on upgrade. Never --zap: it deletes user data.
  # --force: the app itself is already set aside.
  brew uninstall --cask --force t3-code
fi
mv "$incoming" "$INSTALLED"
rm -rf "$previous" "$legacy_previous"

open "$INSTALLED"
log "Installed and opened $INSTALLED"

if [[ -f "$HOME/Library/LaunchAgents/com.t3tools.t3code.service.plist" && -x "$HOME/.t3/bin/t3" ]]; then
  "$HOME/.t3/bin/t3" service restart
fi
