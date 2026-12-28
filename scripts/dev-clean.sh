#!/usr/bin/env bash
# Reclaims disk from rebuildable dev artefacts. Previews by default.
#
#   dev-clean.sh                 show what would go
#   dev-clean.sh --apply         delete it
#   --days N   only projects untouched for N days (default 14, 0 = all)
#   --root DIR projects directory (default ~/gh)
#
# Weekly: 0 4 * * 1  /path/to/dev-clean.sh --apply >>~/.local/state/dev-clean.log 2>&1
set -uo pipefail

apply=0 days=14 root="$HOME/gh"
while (($#)); do
  case $1 in
    --apply) apply=1 ;;
    --days) days=${2:?}; shift ;;
    --root) root=${2:?}; shift ;;
    -h | --help) sed -n '2,/^set /{/^set /d;s/^# \{0,1\}//;p}' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

[[ $days =~ ^[0-9]+$ ]] || { echo "--days needs a number" >&2; exit 2; }
root=$(cd "$root" && pwd -P) || exit 1
# Without /proc there is no telling which projects are in use.
[[ -d /proc/self ]] || { echo "Linux only" >&2; exit 1; }

# cron starts with a bare PATH.
PATH="$HOME/.local/bin:$HOME/.local/share/mise/shims:$PATH"

busy=$(
  for p in /proc/[0-9]*; do
    readlink "$p/cwd" "$p/exe"
    tr '\0' '\n' <"$p/cmdline"
    echo
  done 2>/dev/null | grep -F "$root/" | sort -u
)

in_use() { grep -qF -e "$1/" <<<"$busy" || grep -qE -e "${1//./\\.}\$" <<<"$busy"; }

recent() {
  ((days > 0)) || return 1
  local gitdir
  gitdir=$(git -C "$1" rev-parse --absolute-git-dir 2>/dev/null) || return 1
  [[ -n $(find "$gitdir/HEAD" "$gitdir/index" "$gitdir/logs/HEAD" -mtime "-$days" 2>/dev/null) ]]
}

run() {
  if ((apply)); then "$@"; else echo "would run: $*"; fi
}

echo "== build artefacts under $root"
total=0
while IFS= read -r -d '' dir; do
  parent=${dir%/*}
  # Only what git ignores and tracks nothing in: some repos commit node_modules.
  git -C "$parent" check-ignore -q "$dir" 2>/dev/null || continue
  [[ -z $(git -C "$parent" ls-files -- "$dir" | head -n1) ]] || continue
  project=$(git -C "$parent" rev-parse --show-toplevel 2>/dev/null) || continue
  if in_use "$project"; then echo "in use, kept: $dir"; continue; fi
  recent "$project" && continue
  kb=$(du -sk "$dir" 2>/dev/null | cut -f1)
  total=$((total + ${kb:-0}))
  printf '%8sM %s\n' "$((${kb:-0} / 1024))" "$dir"
  ((apply)) && find "$dir" -delete
done < <(find "$root" -name .git -prune -o -type d \
  \( -name node_modules -o -name deps -o -name _build -o -name .venv -o -name target \
  -o -name .next -o -name .elixir_ls -o -name .expert -o -path '*/vendor/bundle' \) -prune -print0)
echo "artefacts: $((total / 1024))M"

echo "== package caches (unused entries only where the tool can tell)"
has() { command -v "$1" >/dev/null; }
has pnpm && run pnpm store prune
has npm && run npm cache clean --force
has yarn && run yarn cache clean
has uv && run uv cache prune
has pip && run pip cache purge
has go && run go clean -cache -modcache

echo "== docker: build cache and images unused for a week"
if has docker; then
  sockets=("")
  rootless="/run/user/$(id -u)/docker.sock"
  [[ -S $rootless ]] && sockets+=("unix://$rootless")
  for host in "${sockets[@]}"; do
    DOCKER_HOST=${host:-${DOCKER_HOST:-}} run docker builder prune -af --filter until=168h
    DOCKER_HOST=${host:-${DOCKER_HOST:-}} run docker image prune -af --filter until=168h
  done
fi

echo "== toolchains no project config asks for"
if has mise && has python3; then
  # Rust is left out: pruning it can remove rustup's default toolchain.
  mapfile -t tools < <(mise ls --prunable --json 2>/dev/null |
    python3 -c 'import json,sys; [print(f"{t}@{v['"'"'version'"'"']}") for t, vs in json.load(sys.stdin).items() if t != "rust" for v in vs]')
  if ((${#tools[@]})); then
    printf '  %s\n' "${tools[@]}"
    for tool in "${tools[@]}"; do run mise uninstall "$tool"; done
  fi
fi

((apply)) || echo "Preview only. Re-run with --apply to delete."
df -h "$root" | tail -n1
