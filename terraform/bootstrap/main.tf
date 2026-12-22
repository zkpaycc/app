locals {
  # Build a strict CEL list literal for assertion.actor_id in [...] (SEC-07, D-151)
  prod_actor_cel_list = "[${join(", ", [for id in var.authorized_prod_actor_ids : "'${id}'"])}]"

  ci_apis = toset([
    "cloudkms.googleapis.com",
    "cloudresourcemanager.googleapis.com",
    "iam.googleapis.com",
    "iamcredentials.googleapis.com",
    "storage.googleapis.com",
    "sts.googleapis.com",
  ])
}

resource "google_project_service" "ci_apis" {
  for_each = local.ci_apis

  project            = var.ci_project_id
  service            = each.value
  disable_on_destroy = false
}

# ---------------------------------------------------------------------------
# CMEK-encrypted, versioned GCS bucket for Terraform remote state (OPS-01)
# ---------------------------------------------------------------------------

data "google_storage_project_service_account" "gcs_account" {
  project    = var.ci_project_id
  depends_on = [google_project_service.ci_apis]
}

resource "google_kms_key_ring" "tfstate" {
  name       = "zkpay-tfstate"
  location   = var.region
  project    = var.ci_project_id
  depends_on = [google_project_service.ci_apis]
}

resource "google_kms_crypto_key" "tfstate" {
  name            = "tfstate-bucket-cmek"
  key_ring        = google_kms_key_ring.tfstate.id
  rotation_period = "7776000s" # 90 days
  purpose         = "ENCRYPT_DECRYPT"

  lifecycle {
    prevent_destroy = true
  }
}

resource "google_kms_crypto_key_iam_member" "gcs_encrypter" {
  crypto_key_id = google_kms_crypto_key.tfstate.id
  role          = "roles/cloudkms.cryptoKeyEncrypterDecrypter"
  member        = "serviceAccount:${data.google_storage_project_service_account.gcs_account.email_address}"
}

resource "google_storage_bucket" "tfstate" {
  name                        = var.state_bucket_name
  project                     = var.ci_project_id
  location                    = var.region
  storage_class               = "STANDARD"
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  force_destroy               = false
  labels                      = var.labels

  versioning {
    enabled = true
  }

  encryption {
    default_kms_key_name = google_kms_crypto_key.tfstate.id
  }

  lifecycle_rule {
    condition {
      num_newer_versions = 30
    }
    action {
      type = "Delete"
    }
  }

  lifecycle {
    prevent_destroy = true
  }

  depends_on = [google_kms_crypto_key_iam_member.gcs_encrypter]
}

# ---------------------------------------------------------------------------
# Dedicated Workload Identity Federation pools (SEC-07, D-151)
# Separate pools ensure a staging OIDC token can never impersonate production.
# ---------------------------------------------------------------------------

resource "google_iam_workload_identity_pool" "staging" {
  project                   = var.ci_project_id
  workload_identity_pool_id = "github-staging"
  display_name              = "GitHub Actions Staging"
  description               = "OIDC pool for zkpaycc/app PR plans and staging deployments."
  depends_on                = [google_project_service.ci_apis]
}

resource "google_iam_workload_identity_pool_provider" "github_staging" {
  project                            = var.ci_project_id
  workload_identity_pool_id          = google_iam_workload_identity_pool.staging.workload_identity_pool_id
  workload_identity_pool_provider_id = "github-oidc"
  display_name                       = "GitHub OIDC (Staging + PR Plan)"

  oidc {
    issuer_uri = "https://token.actions.githubusercontent.com"
  }

  attribute_mapping = {
    "google.subject"           = "assertion.sub"
    "attribute.repository"     = "assertion.repository"
    "attribute.ref"            = "assertion.ref"
    "attribute.event_name"     = "assertion.event_name"
    "attribute.workflow_ref"   = "assertion.workflow_ref"
    "attribute.actor_id"       = "assertion.actor_id"
    "attribute.repository_own" = "assertion.repository_owner"
  }

  # Allows PR plans and staging applies/deploys from zkpaycc/app only.
  attribute_condition = "assertion.repository == '${var.github_repository}' && assertion.repository_owner == '${var.github_repository_owner}' && (assertion.event_name == 'pull_request' || assertion.event_name == 'workflow_run' || assertion.event_name == 'workflow_dispatch')"
}

resource "google_iam_workload_identity_pool" "production" {
  project                   = var.ci_project_id
  workload_identity_pool_id = "github-production"
  display_name              = "GitHub Actions Production"
  description               = "Strict OIDC pool for manual main-branch production applies and deploys (D-151)."
  depends_on                = [google_project_service.ci_apis]
}

resource "google_iam_workload_identity_pool_provider" "github_production" {
  project                            = var.ci_project_id
  workload_identity_pool_id          = google_iam_workload_identity_pool.production.workload_identity_pool_id
  workload_identity_pool_provider_id = "github-oidc"
  display_name                       = "GitHub OIDC (Production Manual Gate)"

  oidc {
    issuer_uri = "https://token.actions.githubusercontent.com"
  }

  attribute_mapping = {
    "google.subject"         = "assertion.sub"
    "attribute.repository"   = "assertion.repository"
    "attribute.ref"          = "assertion.ref"
    "attribute.event_name"   = "assertion.event_name"
    "attribute.workflow_ref" = "assertion.workflow_ref"
    "attribute.actor_id"     = "assertion.actor_id"
  }

  # Strict D-151 / SEC-07 gate: manual workflow_dispatch on main by a named actor running terraform.yml or cd.yml.
  attribute_condition = "assertion.repository == '${var.github_repository}' && assertion.ref == 'refs/heads/main' && assertion.event_name == 'workflow_dispatch' && (assertion.workflow_ref == '${var.terraform_workflow_ref}' || assertion.workflow_ref == '${var.cd_workflow_ref}') && assertion.actor_id in ${local.prod_actor_cel_list}"
}

# ---------------------------------------------------------------------------
# CI Service Accounts (zero user-managed keys; WIF impersonation only)
# ---------------------------------------------------------------------------

resource "google_service_account" "tf_plan" {
  project      = var.ci_project_id
  account_id   = "zkpay-tf-plan"
  display_name = "zkpay Terraform Read-Only Plan SA"
  depends_on   = [google_project_service.ci_apis]
}

resource "google_service_account" "tf_apply_staging" {
  project      = var.ci_project_id
  account_id   = "zkpay-tf-apply-staging"
  display_name = "zkpay Terraform Apply SA (Staging)"
  depends_on   = [google_project_service.ci_apis]
}

resource "google_service_account" "tf_apply_production" {
  project      = var.ci_project_id
  account_id   = "zkpay-tf-apply-prod"
  display_name = "zkpay Terraform Apply SA (Production)"
  depends_on   = [google_project_service.ci_apis]
}

resource "google_service_account" "cd_deploy_staging" {
  project      = var.ci_project_id
  account_id   = "zkpay-cd-deploy-staging"
  display_name = "zkpay CD Deploy SA (Staging)"
  depends_on   = [google_project_service.ci_apis]
}

resource "google_service_account" "cd_deploy_production" {
  project      = var.ci_project_id
  account_id   = "zkpay-cd-deploy-prod"
  display_name = "zkpay CD Deploy SA (Production)"
  depends_on   = [google_project_service.ci_apis]
}

# WIF bindings (staging pool -> plan / staging SAs; production pool -> prod SAs only)

resource "google_service_account_iam_member" "wif_tf_plan" {
  service_account_id = google_service_account.tf_plan.name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.staging.name}/attribute.repository/${var.github_repository}"
}

resource "google_service_account_iam_member" "wif_tf_apply_staging" {
  service_account_id = google_service_account.tf_apply_staging.name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.staging.name}/attribute.repository/${var.github_repository}"
}

resource "google_service_account_iam_member" "wif_cd_deploy_staging" {
  service_account_id = google_service_account.cd_deploy_staging.name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.staging.name}/attribute.repository/${var.github_repository}"
}

resource "google_service_account_iam_member" "wif_tf_apply_production" {
  service_account_id = google_service_account.tf_apply_production.name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.production.name}/attribute.repository/${var.github_repository}"
}

resource "google_service_account_iam_member" "wif_cd_deploy_production" {
  service_account_id = google_service_account.cd_deploy_production.name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.production.name}/attribute.repository/${var.github_repository}"
}

# State bucket permissions

resource "google_storage_bucket_iam_member" "tf_plan_state_viewer" {
  bucket = google_storage_bucket.tfstate.name
  role   = "roles/storage.objectViewer"
  member = "serviceAccount:${google_service_account.tf_plan.email}"
}

resource "google_storage_bucket_iam_member" "tf_plan_state_lock" {
  # GCS state locking requires creating/deleting temporary .tflock objects during `terraform plan`.
  bucket = google_storage_bucket.tfstate.name
  role   = "roles/storage.objectAdmin"
  member = "serviceAccount:${google_service_account.tf_plan.email}"
}

resource "google_storage_bucket_iam_member" "tf_apply_staging_state" {
  bucket = google_storage_bucket.tfstate.name
  role   = "roles/storage.objectAdmin"
  member = "serviceAccount:${google_service_account.tf_apply_staging.email}"
}

resource "google_storage_bucket_iam_member" "tf_apply_prod_state" {
  bucket = google_storage_bucket.tfstate.name
  role   = "roles/storage.objectAdmin"
  member = "serviceAccount:${google_service_account.tf_apply_production.email}"
}

# Read-only viewer for `terraform plan` across staging and production projects

resource "google_project_iam_member" "tf_plan_staging_viewer" {
  project = var.staging_project_id
  role    = "roles/viewer"
  member  = "serviceAccount:${google_service_account.tf_plan.email}"
}

resource "google_project_iam_member" "tf_plan_prod_viewer" {
  project = var.production_project_id
  role    = "roles/viewer"
  member  = "serviceAccount:${google_service_account.tf_plan.email}"
}

# Scoped CD deploy roles (push images + deploy Cloud Run services/workers/jobs; never touches KMS or IAM)

resource "google_project_iam_member" "cd_staging_ar_writer" {
  project = var.staging_project_id
  role    = "roles/artifactregistry.writer"
  member  = "serviceAccount:${google_service_account.cd_deploy_staging.email}"
}

resource "google_project_iam_member" "cd_staging_run_developer" {
  project = var.staging_project_id
  role    = "roles/run.developer"
  member  = "serviceAccount:${google_service_account.cd_deploy_staging.email}"
}

resource "google_project_iam_member" "cd_prod_ar_writer" {
  project = var.production_project_id
  role    = "roles/artifactregistry.writer"
  member  = "serviceAccount:${google_service_account.cd_deploy_production.email}"
}

resource "google_project_iam_member" "cd_prod_staging_ar_reader" {
  project = var.staging_project_id
  role    = "roles/artifactregistry.reader"
  member  = "serviceAccount:${google_service_account.cd_deploy_production.email}"
}

resource "google_project_iam_member" "cd_prod_run_developer" {
  project = var.production_project_id
  role    = "roles/run.developer"
  member  = "serviceAccount:${google_service_account.cd_deploy_production.email}"
}
