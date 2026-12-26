#!/usr/bin/env bash
# Owner-operated bootstrap for the shared preview project on Google Cloud.
#
# Run it in an authorized Cloud Shell for the sandbox project, which hosts the
# backend previews. It enables the APIs they need, creates the frontend
# preview service account and Google's Cloud Tasks and Cloud Scheduler
# service agents, trusts Vercel only for the project's preview deployments,
# and prints the Vercel Preview identifiers. It never reads, writes or prints
# a secret value. Rerunning it is safe and converges. It removes nothing that
# an earlier version created or granted.
#
# Usage:
#   bootstrap-sandbox-wif.sh \
#     --project-id <id> \
#     --vercel-team-slug <slug> --vercel-project <name> \
#     --vercel-owner-id <team_…> --vercel-project-id <prj_…> \
#     [--project-number <number>] [--dry-run]
#
# Vercel IDs: the project's settings or `vercel project inspect`; the
# project must use OIDC Federation in Team issuer mode.
# --dry-run prints every command instead of running it.
set -euo pipefail

# A pool dedicated to this one provider, so no other provider can map to
# the same subject.
vercel_pool_id="workspace-vercel"
vercel_provider_id="vercel"
dry_run=false
project_id=""
project_number=""
vercel_team_slug=""
vercel_project=""
vercel_owner_id=""
vercel_project_id=""

usage() {
  sed -n '2,21p' "$0" | sed 's/^# \{0,1\}//'
  exit 2
}

fail() {
  echo "bootstrap-sandbox-wif: $*" >&2
  exit 1
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --project-id) project_id="${2:-}"; shift 2 ;;
    --project-number) project_number="${2:-}"; shift 2 ;;
    --vercel-team-slug) vercel_team_slug="${2:-}"; shift 2 ;;
    --vercel-project) vercel_project="${2:-}"; shift 2 ;;
    --vercel-owner-id) vercel_owner_id="${2:-}"; shift 2 ;;
    --vercel-project-id) vercel_project_id="${2:-}"; shift 2 ;;
    --dry-run) dry_run=true; shift ;;
    -h | --help) usage ;;
    *) fail "unknown argument: $1" ;;
  esac
done

validate_inputs() {
  # Byte-wise: in a UTF-8 locale, ranges such as [a-z] admit accented
  # letters and ${#…} counts characters, not bytes.
  local LC_ALL=C
  [[ "$project_id" =~ ^[a-z][a-z0-9-]{4,28}[a-z0-9]$ ]] || fail "--project-id must be a Google Cloud project ID"
  # The Vercel values land in the provider's CEL condition and the trusted
  # subject, so they admit no quote, colon or space.
  [[ "$vercel_team_slug" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?$ ]] || fail "--vercel-team-slug must be the Vercel team slug"
  [[ "$vercel_project" =~ ^[a-z0-9._-]{1,100}$ ]] || fail "--vercel-project must be the Vercel project name"
  [[ "$vercel_owner_id" =~ ^team_[A-Za-z0-9]+$ ]] || fail "--vercel-owner-id must be the Vercel team ID"
  [[ "$vercel_project_id" =~ ^prj_[A-Za-z0-9]+$ ]] || fail "--vercel-project-id must be the Vercel project ID"
  # google.subject maps to at most 127 bytes; the C locale counts bytes.
  vercel_subject="owner:${vercel_team_slug}:project:${vercel_project}:environment:preview"
  ((${#vercel_subject} <= 127)) ||
    fail "--vercel-team-slug and --vercel-project make a preview subject longer than Google's 127 bytes"
  if [[ -n "$project_number" && ! "$project_number" =~ ^[1-9][0-9]{5,19}$ ]]; then
    fail "--project-number must be numeric"
  fi
}
validate_inputs

print_command() {
  printf '+'
  printf ' %q' "$@"
  printf '\n'
}

run() {
  print_command "$@"
  if [[ "$dry_run" == false ]]; then
    "$@"
  fi
}

# True when the described resource already exists. Dry runs assume it
# does not, so they print every create.
exists() {
  [[ "$dry_run" == false ]] && "$@" >/dev/null 2>&1
}

# Live runs always resolve the number from the approved project ID, before
# any change, so a mistyped --project-number never grants another
# project's service agents access here.
if [[ "$dry_run" == false ]]; then
  resolved_number="$(gcloud projects describe "$project_id" --format='value(projectNumber)')"
  [[ "$resolved_number" =~ ^[1-9][0-9]{5,19}$ ]] || fail "could not resolve the number of $project_id"
  if [[ -n "$project_number" && "$project_number" != "$resolved_number" ]]; then
    fail "--project-number does not belong to $project_id"
  fi
  project_number="$resolved_number"
elif [[ -z "$project_number" ]]; then
  project_number="000000000000"
fi

if [[ "$dry_run" == false ]]; then
  # Billing reads charge quota to the sandbox, not the caller's default project.
  billing_enabled="$(CLOUDSDK_BILLING_QUOTA_PROJECT="$project_id" \
    gcloud billing projects describe "$project_id" --format='value(billingEnabled)')"
  [[ "$billing_enabled" == "True" ]] || fail "billing is not enabled on $project_id; link the approved billing account first"
fi

sa_email() { echo "$1@${project_id}.iam.gserviceaccount.com"; }

# Like run, but retries Google's per-minute quota and rate refusals with
# backoff (service accounts: 5 creations a minute) and treats an already
# existing resource as success, so reruns and races converge.
run_with_quota_retry() {
  local attempt=1 max_attempts=6 delay=15 output
  print_command "$@"
  [[ "$dry_run" == false ]] || return 0
  while true; do
    if output="$("$@" 2>&1)"; then
      [[ -z "$output" ]] || printf '%s\n' "$output"
      return 0
    fi
    if grep -qiE 'already exists|ALREADY_EXISTS' <<<"$output"; then
      echo "already exists; continuing"
      return 0
    fi
    if ((attempt < max_attempts)) &&
      grep -qiE 'RESOURCE_EXHAUSTED|quota|rate limit|rateLimitExceeded|too many requests|\b429\b' <<<"$output"; then
      echo "quota or rate limit (attempt ${attempt}/${max_attempts}); retrying in ${delay}s" >&2
      sleep "$delay"
      attempt=$((attempt + 1))
      delay=$((delay * 2 > 60 ? 60 : delay * 2))
      continue
    fi
    printf '%s\n' "$output" >&2
    return 1
  done
}

frontend_account=workspace-frontend-preview
vercel_pool_name="projects/${project_number}/locations/global/workloadIdentityPools/${vercel_pool_id}"
vercel_issuer="https://oidc.vercel.com/${vercel_team_slug}"

echo "== APIs"
run gcloud services enable --project "$project_id" \
  artifactregistry.googleapis.com cloudbilling.googleapis.com \
  cloudresourcemanager.googleapis.com cloudscheduler.googleapis.com \
  cloudtasks.googleapis.com cloudtrace.googleapis.com compute.googleapis.com \
  iam.googleapis.com iamcredentials.googleapis.com logging.googleapis.com \
  monitoring.googleapis.com run.googleapis.com secretmanager.googleapis.com \
  storage.googleapis.com sts.googleapis.com telemetry.googleapis.com

echo "== Frontend preview service account"
exists gcloud iam service-accounts describe "$(sa_email "$frontend_account")" --project "$project_id" ||
  run_with_quota_retry gcloud iam service-accounts create "$frontend_account" --project "$project_id" \
    --display-name "Workspace frontend-preview"

# No Cloud Tasks grant: the preview stacks and nightly workers grant their
# own runtimes access to their queues and invokers. This script never
# revokes an earlier grant.

echo "== Google service agents that sign Cloud Tasks and Cloud Scheduler requests"
run gcloud beta services identity create --service cloudtasks.googleapis.com --project "$project_id" --format=none
run gcloud beta services identity create --service cloudscheduler.googleapis.com --project "$project_id" --format=none

# Creates the pool and its OIDC provider, then converges the provider's
# issuer, audiences, mapping and condition (the remaining arguments) on
# reruns.
ensure_oidc_provider() {
  local pool="$1" pool_display="$2" provider="$3" provider_display="$4"
  shift 4
  exists gcloud iam workload-identity-pools describe "$pool" --project "$project_id" --location global ||
    run gcloud iam workload-identity-pools create "$pool" --project "$project_id" --location global \
    --display-name "$pool_display"
  exists gcloud iam workload-identity-pools providers describe "$provider" \
    --project "$project_id" --location global --workload-identity-pool "$pool" ||
    run gcloud iam workload-identity-pools providers create-oidc "$provider" \
    --project "$project_id" --location global --workload-identity-pool "$pool" \
    --display-name "$provider_display" "$@"
  run gcloud iam workload-identity-pools providers update-oidc "$provider" \
    --project "$project_id" --location global --workload-identity-pool "$pool" "$@"
}

# Grant by subject only when the provider is its pool's sole provider and
# trusts only keys discovered from its issuer: uploaded signing keys would
# replace the issuer's published keys as the trust root.
require_trusted_provider() {
  local pool="$1" provider="$2" issuer="$3" providers issuer_uri jwks_json
  [[ "$dry_run" == false ]] || return 0
  provider_field() {
    gcloud iam workload-identity-pools providers describe "$provider" \
      --project "$project_id" --location global --workload-identity-pool "$pool" \
      --format="value($1)"
  }
  # Checked assignments: a failed read must stop here, never look empty.
  providers="$(gcloud iam workload-identity-pools providers list --project "$project_id" \
    --location global --workload-identity-pool "$pool" --format='value(name)')" ||
    fail "could not list the providers of pool $pool"
  [[ "$providers" == "projects/${project_number}/locations/global/workloadIdentityPools/${pool}/providers/${provider}" ]] ||
    fail "pool $pool must contain only provider $provider before access is granted"
  issuer_uri="$(provider_field oidc.issuerUri)" ||
    fail "could not read the issuer of provider $provider"
  jwks_json="$(provider_field oidc.jwksJson)" ||
    fail "could not read the signing keys of provider $provider"
  [[ "$issuer_uri" == "$issuer" ]] ||
    fail "provider $provider must use the issuer $issuer"
  [[ -z "$jwks_json" ]] ||
    fail "provider $provider has uploaded signing keys; remove them so the issuer's published keys are the trust root"
}

echo "== Workload identity federation for Vercel preview deployments"
# Vercel's claims cannot tell preview branches apart, so every preview
# deployment of the project shares the frontend preview identity. The
# sandbox provider admits the preview environment only.
vercel_mapping="google.subject=assertion.sub,attribute.owner_id=assertion.owner_id,attribute.project_id=assertion.project_id,attribute.environment=assertion.environment"
vercel_condition="assertion.owner_id=='${vercel_owner_id}' && assertion.project_id=='${vercel_project_id}' && assertion.environment=='preview'"
ensure_oidc_provider "$vercel_pool_id" "Vercel OIDC" "$vercel_provider_id" "Vercel preview" \
  --issuer-uri "$vercel_issuer" \
  --allowed-audiences "https://vercel.com/${vercel_team_slug}" \
  --attribute-mapping "$vercel_mapping" \
  --attribute-condition "$vercel_condition"
require_trusted_provider "$vercel_pool_id" "$vercel_provider_id" "$vercel_issuer"
run gcloud iam service-accounts add-iam-policy-binding "$(sa_email "$frontend_account")" --project "$project_id" \
  --role roles/iam.workloadIdentityUser --format=none \
  --member "principal://iam.googleapis.com/${vercel_pool_name}/subject/${vercel_subject}"

cat <<EOF

== Vercel Preview environment variables (no secret values)
WORKSPACE_GCP_PROJECT_NUMBER=${project_number}
WORKSPACE_WIF_POOL=${vercel_pool_id}
WORKSPACE_WIF_PROVIDER=${vercel_provider_id}
WORKSPACE_FRONTEND_SERVICE_ACCOUNT=$(sa_email "$frontend_account")
EOF
