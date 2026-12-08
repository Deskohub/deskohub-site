#!/usr/bin/env bash
# Owner-operated bootstrap for the production backend. --dry-run prints commands.
set -euo pipefail

project_id=deskohub-workspace-production
project_number=967395433381
region=europe-west1
state_bucket="${project_id}-workspace-state"
environment_name=workspace-gcp-production
github_repository=Deskohub/deskohub-site
pool_id=workspace-production-github
provider_id=deskohub-workspace
vercel_pool_id=workspace-vercel
vercel_provider_id=vercel
vercel_issuer=https://oidc.vercel.com/filip-kalny-projects
pool_root="projects/${project_number}/locations/global/workloadIdentityPools"
trusted_subject='repo:Deskohub@361691508/deskohub-site@1015951989:environment:workspace-gcp-production'
vercel_subject='owner:filip-kalny-projects:project:deskohub-workspace-site:environment:production'
runtime_accounts=(workspace-api workspace-tasks-worker workspace-scheduler-worker workspace-webhooks)
invoker_accounts=(workspace-tasks-invoker workspace-scheduler-invoker)
managed_secrets=(workspace-database-url workspace-better-auth-secrets workspace-reservation-access-token-secret)

fail() {
  echo "bootstrap-production-wif: $*" >&2
  exit 1
}

dry_run=false
case "$#" in
  0) ;;
  1) [[ "$1" == --dry-run ]] || fail "usage: $0 [--dry-run]"; dry_run=true ;;
  *) fail "usage: $0 [--dry-run]" ;;
esac

sa_email() {
  printf '%s@%s.iam.gserviceaccount.com' "$1" "$project_id"
}
deployer="$(sa_email workspace-deployer)"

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

if [[ "$dry_run" == false ]]; then
  resolved_number="$(gcloud projects describe "$project_id" --format='value(projectNumber)')"
  [[ "$resolved_number" == "$project_number" ]] || fail "unexpected production project number"
fi

run gcloud services enable --project "$project_id" \
  artifactregistry.googleapis.com cloudbilling.googleapis.com \
  cloudresourcemanager.googleapis.com cloudscheduler.googleapis.com \
  cloudtasks.googleapis.com cloudtrace.googleapis.com compute.googleapis.com \
  iam.googleapis.com iamcredentials.googleapis.com logging.googleapis.com \
  monitoring.googleapis.com run.googleapis.com secretmanager.googleapis.com \
  storage.googleapis.com sts.googleapis.com telemetry.googleapis.com

for account in workspace-deployer "${runtime_accounts[@]}" "${invoker_accounts[@]}" workspace-mobile-publisher workspace-frontend; do
  exists gcloud iam service-accounts describe "$(sa_email "$account")" --project "$project_id" ||
    run gcloud iam service-accounts create "$account" --project "$project_id"
done

run gcloud beta services identity create --service cloudtasks.googleapis.com --project "$project_id" --format=none
run gcloud beta services identity create --service cloudscheduler.googleapis.com --project "$project_id" --format=none
run gcloud iam service-accounts add-iam-policy-binding "$(sa_email workspace-tasks-invoker)" \
  --project "$project_id" --role roles/iam.serviceAccountTokenCreator --format=none \
  --member "serviceAccount:service-${project_number}@gcp-sa-cloudtasks.iam.gserviceaccount.com"
run gcloud iam service-accounts add-iam-policy-binding "$(sa_email workspace-tasks-invoker)" \
  --project "$project_id" --role roles/iam.serviceAccountUser --format=none \
  --member "serviceAccount:service-${project_number}@gcp-sa-cloudtasks.iam.gserviceaccount.com"
run gcloud iam service-accounts add-iam-policy-binding "$(sa_email workspace-scheduler-invoker)" \
  --project "$project_id" --role roles/iam.serviceAccountTokenCreator --format=none \
  --member "serviceAccount:service-${project_number}@gcp-sa-cloudscheduler.iam.gserviceaccount.com"

run gcloud iam service-accounts add-iam-policy-binding "$(sa_email workspace-tasks-worker)" \
  --project "$project_id" --role roles/iam.serviceAccountOpenIdTokenCreator --format=none \
  --member "serviceAccount:$deployer"

# Creates the pool and its OIDC provider, then converges the provider's
# issuer, audiences, mapping and condition (the remaining arguments) on
# reruns.
github_issuer=https://token.actions.githubusercontent.com
gh_condition="assertion.repository_owner_id=='361691508' && assertion.repository_id=='1015951989' && assertion.ref=='refs/heads/main' && assertion.environment=='${environment_name}' && assertion.workflow_ref=='${github_repository}/.github/workflows/deploy-workspace-production.yml@refs/heads/main'"
ensure_oidc_provider "$pool_id" "GitHub Actions" "$provider_id" "Workspace production" \
  --issuer-uri "$github_issuer" --attribute-mapping google.subject=assertion.sub \
  --attribute-condition "$gh_condition"
require_trusted_provider "$pool_id" "$provider_id" "$github_issuer"
run gcloud iam service-accounts add-iam-policy-binding "$deployer" --project "$project_id" \
  --role roles/iam.workloadIdentityUser --format=none \
  --member "principal://iam.googleapis.com/${pool_root}/${pool_id}/subject/${trusted_subject}"

vercel_condition="assertion.owner_id=='team_MgMQ4MEWijWnYa1R48C2JU5e' && assertion.project_id=='prj_7FliQBcbBiBwGaO2JLrigicnXCRd' && assertion.environment=='production'"
ensure_oidc_provider "$vercel_pool_id" "Vercel OIDC" "$vercel_provider_id" "Vercel production" \
  --issuer-uri "$vercel_issuer" --allowed-audiences https://vercel.com/filip-kalny-projects \
  --attribute-mapping google.subject=assertion.sub --attribute-condition "$vercel_condition"
require_trusted_provider "$vercel_pool_id" "$vercel_provider_id" "$vercel_issuer"
run gcloud iam service-accounts add-iam-policy-binding "$(sa_email workspace-frontend)" \
  --project "$project_id" --role roles/iam.workloadIdentityUser --format=none \
  --member "principal://iam.googleapis.com/${pool_root}/${vercel_pool_id}/subject/${vercel_subject}"

exists gcloud storage buckets describe "gs://${state_bucket}" ||
  run gcloud storage buckets create "gs://${state_bucket}" --project "$project_id" \
    --location "$region" --uniform-bucket-level-access
run gcloud storage buckets update "gs://${state_bucket}" --versioning
exists gcloud artifacts repositories describe workspace --project "$project_id" --location "$region" ||
  run gcloud artifacts repositories create workspace --project "$project_id" --location "$region" \
    --repository-format=docker --immutable-tags
for secret_id in "${managed_secrets[@]}"; do
  exists gcloud secrets describe "$secret_id" --project "$project_id" ||
    run gcloud secrets create "$secret_id" --project "$project_id" --replication-policy=automatic
done

for role in roles/run.admin roles/cloudtasks.admin roles/cloudscheduler.admin \
  roles/artifactregistry.admin roles/storage.admin roles/monitoring.alertPolicyEditor \
  roles/compute.viewer roles/logging.viewer roles/cloudtrace.user roles/logging.configWriter \
  roles/serviceusage.serviceUsageConsumer; do
  run gcloud projects add-iam-policy-binding "$project_id" --condition=None --quiet \
    --member "serviceAccount:${deployer}" --role "$role" --format=none
done

# Grants on individual secrets need setIamPolicy, not secret access.
exists gcloud iam roles describe workspaceSecretIamManager --project "$project_id" ||
  run gcloud iam roles create workspaceSecretIamManager --project "$project_id" \
  --title "Workspace secret IAM manager" \
  --permissions secretmanager.secrets.get,secretmanager.secrets.getIamPolicy,secretmanager.secrets.setIamPolicy
# Bound on each managed secret only, never project-wide.
for secret_id in "${managed_secrets[@]}"; do
  run gcloud secrets add-iam-policy-binding "$secret_id" --project "$project_id" \
    --member "serviceAccount:${deployer}" \
    --role "projects/${project_id}/roles/workspaceSecretIamManager" --format=none
done

# The stack grants each queue publisher actAs on the tasks invoker, which
# needs setIamPolicy on that account, not on the project.
exists gcloud iam roles describe workspaceServiceAccountIamManager --project "$project_id" ||
  run gcloud iam roles create workspaceServiceAccountIamManager --project "$project_id" \
  --title "Workspace service account IAM manager" \
  --permissions iam.serviceAccounts.get,iam.serviceAccounts.getIamPolicy,iam.serviceAccounts.setIamPolicy
run gcloud iam service-accounts add-iam-policy-binding "$(sa_email workspace-tasks-invoker)" \
  --project "$project_id" --member "serviceAccount:${deployer}" \
  --role "projects/${project_id}/roles/workspaceServiceAccountIamManager" --format=none

echo "== Deployer may attach only the Workspace runtime and invoker accounts"
for account in "${runtime_accounts[@]}" "${invoker_accounts[@]}"; do
  run gcloud iam service-accounts add-iam-policy-binding "$(sa_email "$account")" \
    --project "$project_id" --member "serviceAccount:${deployer}" \
    --role roles/iam.serviceAccountUser --format=none
done

# Set these in the protected main-only GitHub environment.
gh_env=(--repo "$github_repository" --env "$environment_name")
print_command gh variable set GCP_PRODUCTION_WIF_PROVIDER "${gh_env[@]}" \
  --body "${pool_root}/${pool_id}/providers/${provider_id}"
print_command gh variable set GCP_PRODUCTION_DEPLOY_SA "${gh_env[@]}" --body "$deployer"
print_command gh variable set GCP_PRODUCTION_STATE_BUCKET "${gh_env[@]}" --body "$state_bucket"
printf '%s\n' 'Set GCP_PRODUCTION_DATABASE_URL_VERSION and GCP_PRODUCTION_AUTH_SIGNING_KEYS_VERSION to pinned Secret Manager versions.' \
  'Set GCP_PRODUCTION_ALERT_CHANNELS to comma-separated Monitoring channel resource names.' \
  'For OTLP, set POSTHOG_INGEST_HOST and NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN together.'
printf '%s\n' 'After configuring the protected environment and adding the pinned secret versions:'
print_command gh variable set WORKSPACE_GCP_PRODUCTION_BACKEND_DEPLOY --repo "$github_repository" --body true

# Run these from the linked Vercel project. Keep the local transport until the API is verified.
print_command vercel env add WORKSPACE_GCP_PROJECT_NUMBER production --value "$project_number"
print_command vercel env add WORKSPACE_WIF_POOL production --value "$vercel_pool_id"
print_command vercel env add WORKSPACE_WIF_PROVIDER production --value "$vercel_provider_id"
print_command vercel env add WORKSPACE_FRONTEND_SERVICE_ACCOUNT production --value "$(sa_email workspace-frontend)"
printf '%s\n' 'Set WORKSPACE_API_ORIGIN to the verified Cloud Run service URL before switching transport to rpc.'
printf '%s\n' 'Run: vercel env add WORKSPACE_API_ORIGIN production' \
  'After verifying production RPC, set the release gate before activating Vercel RPC:'
print_command gh variable set WORKSPACE_EMAIL_PREFERENCES_TRANSPORT \
  --repo "$github_repository" --env 'Production – deskohub-workspace-site' --body rpc
print_command vercel env add WORKSPACE_EMAIL_PREFERENCES_TRANSPORT production --value rpc
