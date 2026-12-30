#!/usr/bin/env bash
# Update every fleet machine to the fork's origin/main. Run it from any machine that can
# SSH to the others by name; the Pro is the usual one. Must run on macOS's bash 3.2.
set -euo pipefail

usage() {
  cat <<'USAGE'
Usage: scripts/fork/update-fleet.sh [options]
  --swap-pro       Also replace the desktop app and background server on the Pro
                   (restarts running threads).
                   Without it the new app is only staged there.
  --skip-pro       Leave the Pro out, including the final link check that runs on it.
  --skip-old-pro   Leave old-pro out.
  --hosts <csv>    Only these: agents-1,mini,air,old-pro,pro
USAGE
}

die() { echo "update-fleet: $*" >&2; exit 1; }

hosts="agents-1,mini,air,old-pro,pro"
swap_pro=0
skip_pro=0
skip_old_pro=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --swap-pro) swap_pro=1 ;;
    --skip-pro) skip_pro=1 ;;
    --skip-old-pro) skip_old_pro=1 ;;
    --hosts) [[ $# -ge 2 && -n "$2" ]] || die "--hosts needs a value"; hosts="$2"; shift ;;
    -h | --help) usage; exit 0 ;;
    *) usage >&2; die "unknown option: $1" ;;
  esac
  shift
done
for host in ${hosts//,/ }; do
  case "$host" in
    agents-1 | mini | air | old-pro | pro) ;;
    *) die "unknown host: $host" ;;
  esac
done

wants() {
  case "$1" in
    pro) [[ "$skip_pro" -eq 0 ]] || return 1 ;;
    old-pro) [[ "$skip_old_pro" -eq 0 ]] || return 1 ;;
  esac
  [[ ",$hosts," == *",$1,"* ]]
}
[[ "$swap_pro" -eq 0 ]] || wants pro || die "--swap-pro needs the pro host"

is_local() {
  case "$1:$(hostname)" in
    agents-1:agents-1* | old-pro:old-pro* | mini:*Mac-Mini* | pro:*MacBook-Pro*) return 0 ;;
    *) return 1 ;;
  esac
}

# Runs the bash script on stdin on a host. Arguments must not need quoting.
run_on() {
  local host="$1"
  shift
  # The braces make bash read the whole script before a command inside can eat stdin.
  {
    printf '{\nset -euo pipefail\n'
    cat
    printf '\n} </dev/null\n'
  } | if is_local "$host"; then
    bash -s -- "$@"
  else
    ssh -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=30 "$host" bash -s -- "$@"
  fi
}

clone_of() {
  # Relative to the host's home directory.
  if [[ "$1" == agents-1 ]]; then echo dev/t3code; else echo Desktop/dev/t3code; fi
}

sync_clone() {
  run_on "$1" "$(clone_of "$1")" <<'REMOTE'
cd "$HOME/$1"
git config --replace-all remote.origin.fetch '+refs/heads/main:refs/remotes/origin/main'
git fetch origin main
branch="$(git symbolic-ref --quiet --short HEAD || echo 'detached HEAD')"
if [[ "$branch" != main ]]; then
  echo "$PWD is on $branch, not main. Switch it to main, then run this again." >&2
  exit 1
fi
if [[ -n "$(git status --porcelain --untracked-files=no)" ]]; then
  echo "$PWD has uncommitted changes. Commit or move them, then run this again." >&2
  exit 1
fi
git merge --ff-only origin/main
if [[ "$(git rev-parse HEAD)" != "$(git rev-parse origin/main)" ]]; then
  echo "$PWD has local commits that origin/main lacks." >&2
  exit 1
fi
REMOTE
}

# Prints the archive's path on the mini.
build_on_mini() {
  run_on mini "$(clone_of mini)" <<'REMOTE'
cd "$HOME/$1"
scripts/fork/install-server.sh --build-only
REMOTE
}

install_archive() {
  run_on "$1" "$(clone_of "$1")" "$2" <<'REMOTE'
cd "$HOME/$1"
scripts/fork/install-server.sh --archive "$2"
REMOTE
}

# Copies through this machine, because fleet hosts do not all trust each other's keys.
# Prints the path on the target.
copy_from_mini() {
  local host="$1" source="$2" name dest file
  name="$(basename "$source")"
  dest=".cache/t3-fork"
  for file in "$name" "$name.commit"; do
    if is_local mini; then
      cat "$(dirname "$source")/$file"
    else
      ssh -o BatchMode=yes -o ConnectTimeout=10 mini "cat '$(dirname "$source")/$file'"
    fi | if is_local "$host"; then
      mkdir -p "$HOME/$dest" && cat >"$HOME/$dest/$file"
    else
      ssh -o BatchMode=yes -o ConnectTimeout=10 "$host" "mkdir -p '$dest' && cat > '$dest/$file'"
    fi || return 1
  done
  run_on "$host" "$dest/$name" <<'REMOTE'
echo "$HOME/$1"
REMOTE
}

results="$(mktemp -d)"
trap 'rm -rf "$results"' EXIT

# Runs one host's step, prefixes its output, and records the outcome for the summary.
# `|| return 1` throughout: bash ignores errexit in a function called from a condition.
step() {
  local host="$1"
  shift
  if "$@" 2>&1 | sed "s/^/[$host] /"; then
    echo ok >"$results/$host"
  else
    echo FAILED >"$results/$host"
  fi
}

# agents-1, and old-pro: an Intel Mac cannot run a standalone archive built elsewhere.
update_built_on_host() {
  sync_clone "$1" || return 1
  run_on "$1" "$(clone_of "$1")" <<'REMOTE'
cd "$HOME/$1"
scripts/fork/install-server.sh
REMOTE
}

install_desktop_on_pro() {
  # shellcheck disable=SC2086 # may be two flags
  run_on pro "$(clone_of pro)" $1 <<'REMOTE'
cd "$HOME/$1"
shift
scripts/fork/install-desktop.sh "$@"
REMOTE
}

stage_pro() {
  sync_clone pro || return 1
  install_desktop_on_pro --stage-only
}

# The app and the background server are separate installs, so a swap replaces both.
swap_app_and_server() {
  local archive
  sync_clone pro || return 1
  # Copy first, so a failed copy leaves the app alone.
  archive="$(copy_from_mini pro "$1")" || return 1
  install_desktop_on_pro "--swap --yes" || return 1
  install_archive pro "$archive"
}

update_from_archive() {
  local host="$1" archive="$2"
  if [[ "$host" != mini ]]; then
    sync_clone "$host" || return 1
    archive="$(copy_from_mini "$host" "$archive")" || return 1
  fi
  install_archive "$host" "$archive"
}

build_arm64_archive() {
  sync_clone mini || return 1
  # Only the archive path goes to stdout; build logs go to stderr.
  build_on_mini >"$results/archive"
}

# One arm64 build on the mini serves every Apple Silicon host.
update_arm64_macs() {
  local host archive
  step build build_arm64_archive
  if [[ "$(cat "$results/build")" != ok ]]; then
    for host in mini air pro; do
      if needs_arm64_archive "$host"; then echo "FAILED (no build from the mini)" >"$results/$host"; fi
    done
    return 0
  fi
  archive="$(cat "$results/archive")"
  if wants mini; then step mini update_from_archive mini "$archive" & fi
  if wants air; then step air update_from_archive air "$archive" & fi
  if needs_arm64_archive pro; then step pro swap_app_and_server "$archive" & fi
  wait
}

needs_arm64_archive() {
  wants "$1" || return 1
  [[ "$1" != pro || "$swap_pro" -eq 1 ]]
}

if wants agents-1; then step agents-1 update_built_on_host agents-1 & fi
if wants old-pro; then step old-pro update_built_on_host old-pro & fi
if needs_arm64_archive mini || needs_arm64_archive air || needs_arm64_archive pro; then
  update_arm64_macs &
fi
if wants pro && [[ "$swap_pro" -eq 0 ]]; then step pro stage_pro & fi
wait

status=0
echo
echo "Fleet update:"
for host in agents-1 mini air old-pro pro; do
  wants "$host" || continue
  result="$(cat "$results/$host" 2>/dev/null || echo 'FAILED (no result)')"
  echo "  $host: $result"
  [[ "$result" == ok ]] || status=1
done

if [[ "$skip_pro" -eq 0 ]]; then
  echo
  echo "Linked environments on the Pro:"
  if links="$(run_on pro <<'REMOTE'
"$HOME/.t3/bin/t3" environment list
REMOTE
  )"; then
    echo "$links"
    # One unindented line names each link; its state is on the indented line below.
    total="$(echo "$links" | grep -c '^[^[:space:]].*(.*)$' || true)"
    reachable="$(echo "$links" | grep -c '^[[:space:]]*reachable' || true)"
    if [[ "$total" -eq 0 || "$reachable" -ne "$total" ]]; then
      echo "Only $reachable of $total links are reachable." >&2
      status=1
    fi
  else
    echo "Could not list links on the Pro." >&2
    status=1
  fi
fi
exit "$status"
