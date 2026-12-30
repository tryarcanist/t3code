#!/usr/bin/env bash
# Merge pingdotgg/t3code main into the fork's main and push it.
# A merge, never a rebase: fleet clones must be able to fast-forward.
set -euo pipefail

UPSTREAM_URL="https://github.com/pingdotgg/t3code.git"

usage() {
  cat <<'USAGE'
Usage: scripts/fork/sync-upstream.sh [--no-push] [--dry-run]
  --no-push  Merge locally and stop before pushing.
  --dry-run  Prove the merge is clean, then put main back at origin/main.
USAGE
}

die() {
  echo "sync-upstream: $*" >&2
  exit 1
}

push=1
dry_run=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --no-push) push=0 ;;
    --dry-run) dry_run=1 ;;
    -h | --help) usage; exit 0 ;;
    *) usage >&2; die "unknown option: $1" ;;
  esac
  shift
done

cd "$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)"

if git remote get-url upstream >/dev/null 2>&1; then
  git remote set-url upstream "$UPSTREAM_URL"
else
  git remote add upstream "$UPSTREAM_URL"
fi

git fetch origin +refs/heads/main:refs/remotes/origin/main
git fetch upstream +refs/heads/main:refs/remotes/upstream/main

count="$(git rev-list --count origin/main..upstream/main)"
if [[ "$count" -eq 0 ]]; then
  echo "Already up to date with upstream/main."
  exit 0
fi
echo "$count upstream commit(s) to merge."

branch="$(git symbolic-ref --quiet --short HEAD || echo 'detached HEAD')"
[[ "$branch" == main ]] || die "on $branch. Run this from a clean main checkout."
# Untracked build output (release-cli/) is harmless: git refuses a merge that would overwrite it.
[[ -z "$(git status --porcelain --untracked-files=no)" ]] ||
  die "this checkout has uncommitted changes. Run this from a clean main checkout."

git merge --ff-only origin/main
# Local-only commits would be pushed, or dropped by the dry-run reset.
[[ "$(git rev-parse HEAD)" == "$(git rev-parse origin/main)" ]] ||
  die "local main has commits that origin/main lacks. Push them (git push origin main) or move them to a branch first."

if ! git merge --no-edit upstream/main; then
  conflicts="$(git diff --name-only --diff-filter=U)"
  if [[ -z "$conflicts" ]]; then
    die "git could not merge upstream/main (see the error above). Nothing was pushed."
  fi
  echo
  echo "Merge conflicts. Nothing was pushed. Conflicting files:"
  echo "$conflicts" | sed 's/^/  /'
  echo
  if [[ "$dry_run" -eq 1 ]]; then
    git merge --abort
    echo "Dry run: merge aborted, main is back at origin/main."
  else
    echo "Next, either:"
    echo "  git merge --abort                                      # give up"
    echo "  git add <files> && git commit --no-edit && git push origin main   # after resolving"
  fi
  exit 1
fi

if [[ "$dry_run" -eq 1 ]]; then
  git reset --hard origin/main
  echo "Dry run: upstream/main merges cleanly. main is back at origin/main."
elif [[ "$push" -eq 0 ]]; then
  echo "Merged locally, not pushed. Push with: git push origin main"
else
  git push origin main
  echo "Pushed fork main at $(git rev-parse --short HEAD)."
fi
