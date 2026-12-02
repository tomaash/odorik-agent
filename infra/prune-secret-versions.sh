#!/usr/bin/env bash
set -euo pipefail

# Secret Manager bills every secret version that is not DESTROYED — enabled and
# disabled alike. Rotations add versions and nothing destroys the superseded
# ones, so old values accumulate as pure cost.
#
# For every secret in every project listed, this destroys superseded versions,
# keeping:
#   * the newest enabled version of each secret;
#   * every version a deployed workload references, in ANY Cloud Run region:
#     service templates, revisions receiving traffic, job templates (env vars
#     and secret volumes), and 1st-gen Cloud Functions. Firebase deploys pin an
#     exact version rather than `latest`, so destroying the newest-but-one
#     would take a running function down (see collect-inuse-secret-versions.py);
#   * all versions of the secrets in EXCLUDE_SECRETS (encryption keys: their old
#     versions may still be needed to decrypt stored data).
#
# The scan fails closed: if any listing errors, nothing is destroyed.
# Destroying is irreversible. DRY_RUN=1 (the default) prints the plan only.
#
#   infra/prune-secret-versions.sh                                     # plan for infra/project.env
#   DRY_RUN=0 PROJECTS="proj-a proj-b" infra/prune-secret-versions.sh  # destroy
#   EXCLUDE_SECRETS="CONNECTOR_CREDENTIAL_KEY OTHER_KEY" ...           # override the exclusion list

here="$(dirname "$0")"
if [[ -z "${PROJECTS:-}" ]]; then
  if [[ -z "${PROJECT_ID:-}" ]]; then
    # shellcheck disable=SC1091
    source "$here/project.env"
  fi
  PROJECTS="$PROJECT_ID"
fi

DRY_RUN="${DRY_RUN:-1}"
EXCLUDE_SECRETS="${EXCLUDE_SECRETS:-CONNECTOR_CREDENTIAL_KEY TOKEN_ENCRYPTION_KEY}"
destroyed=0
kept=0
excluded=0

echo "Collecting secret versions referenced by deployed workloads in: $PROJECTS"
# shellcheck disable=SC2086
if ! IN_USE="$(python3 "$here/collect-inuse-secret-versions.py" $PROJECTS)"; then
  echo "!! The in-use scan failed; destroying nothing." >&2
  exit 1
fi
printf '%s\n' "$IN_USE" | sed '/^$/d; s/^/  in use: /'
echo

in_use() {
  printf '%s\n' "$IN_USE" | grep -qxF "$1	$2	$3"
}

is_excluded() {
  local name
  for name in $EXCLUDE_SECRETS; do
    [[ "$name" == "$1" ]] && return 0
  done
  return 1
}

for project in $PROJECTS; do
  echo "== $project"
  while IFS= read -r secret; do
    [[ -n "$secret" ]] || continue
    if is_excluded "$secret"; then
      echo "$secret: excluded; every version kept"
      excluded=$((excluded + 1))
      continue
    fi
    keep="$(gcloud secrets versions list "$secret" \
      --filter='state=ENABLED' \
      --sort-by=~createTime \
      --limit=1 \
      --format='value(name.basename())' \
      --project="$project")"
    if [[ -z "$keep" ]]; then
      echo "!! $secret has no enabled version; skipping so nothing is lost."
      continue
    fi
    echo "$secret: keeping version $keep (newest enabled)"
    kept=$((kept + 1))
    while IFS= read -r version; do
      [[ -n "$version" && "$version" != "$keep" ]] || continue
      if in_use "$project" "$secret" "$version"; then
        echo "   keeping version $version (referenced by a deployed workload)"
        continue
      fi
      if [[ "$DRY_RUN" == "1" ]]; then
        echo "   would destroy version $version"
      else
        gcloud secrets versions destroy "$version" \
          --secret="$secret" \
          --quiet \
          --project="$project" >/dev/null
        echo "   destroyed version $version"
      fi
      destroyed=$((destroyed + 1))
    done < <(gcloud secrets versions list "$secret" \
      --filter='state!=DESTROYED' \
      --format='value(name.basename())' \
      --project="$project")
  done < <(gcloud secrets list --format='value(name.basename())' --project="$project")
done

echo
if [[ "$DRY_RUN" == "1" ]]; then
  echo "Dry run: $destroyed version(s) would be destroyed; $kept secret(s) pruned, $excluded excluded."
  echo "Re-run with DRY_RUN=0 to apply."
else
  echo "Destroyed $destroyed version(s); $kept secret(s) pruned, $excluded excluded."
fi
echo "Secret Manager bills roughly \$0.06 per active version per month."
