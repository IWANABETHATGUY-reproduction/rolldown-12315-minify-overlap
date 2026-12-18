#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

upstream=https://github.com/rolldown/rolldown.git
object_store=.rolldown-upstream.git
git init --bare --quiet --initial-branch=main "$object_store"

if [ "$#" -eq 0 ]; then
  set -- base main head
fi

for revision in "$@"; do
  case "$revision" in
    base) sha=498a8362db2a02cc720bc5d1a0594ed86c1fb0bf ;;
    main) sha=eafb6006d6df4b3968089c0c9fe8df93fe701ea4 ;;
    head|head-bypass) sha=5dd3f4dd28adbe38029f51fc9f70b5615473fc77 ;;
    *) printf 'Unknown revision: %s\n' "$revision" >&2; exit 1 ;;
  esac

  if ! git -C "$object_store" cat-file -e "$sha^{commit}" 2>/dev/null; then
    git -C "$object_store" fetch --no-tags --depth=1 "$upstream" "$sha"
  fi

  mkdir -p "$revision"
  git -C "$object_store" archive "$sha" | tar -xf - -C "$revision"
  if [ "$revision" = head-bypass ]; then
    git apply --directory="$revision" bypass.patch
  fi

  (
    cd "$revision"
    vp install --frozen-lockfile --ignore-scripts
    CARGO_TARGET_DIR="$PWD/target" just build-rolldown
  )
done
