locals {
  actor_cel_list = "[${join(", ", [for id in var.authorized_actor_ids : "'${id}'"])}]"

  ci_apis = toset([
    "cloudkms.googleapis.com",
    "cloudresourcemanager.googleapis.com",
    "iam.googleapis.com",
    "iamcredentials.googleapis.com",
    "storage.googleapis.com",
    "sts.googleapis.com",
  ])

  # Scoped infrastructure apply roles (zero roles/owner, zero roles/cloudkms.signer)
  tf_apply_roles = toset([
    "roles/artifactregistry.admin",
    "roles/certificatemanager.owner",
    "roles/cloudkms.admin",
    "roles/cloudsql.admin",
    "roles/compute.admin",
    "roles/compute.securityAdmin",
    "roles/iam.serviceAccountAdmin",
    "roles/iam.serviceAccountUser",
    "roles/logging.configWriter",
    "roles/memorystore.admin",
    "roles/monitoring.admin",
    "roles/networkconnectivity.admin",
    "roles/networksecurity.admin",
    "roles/resourcemanager.projectIamAdmin",
    "roles/run.admin",
    "roles/secretmanager.admin",
    "roles/servicenetworking.networksAdmin",
    "roles/serviceusage.serviceUsageAdmin",
  ])
}

resource "google_project_service" "ci_apis" {
  for_each = local.ci_apis

  project            = var.project_id
  service            = each.value
  disable_on_destroy = false
}

# ---------------------------------------------------------------------------
# CMEK-encrypted, versioned GCS bucket for Terraform remote state (OPS-01)
# ---------------------------------------------------------------------------

data "google_storage_project_service_account" "gcs_account" {
  project    = var.project_id
  depends_on = [google_project_service.ci_apis]
}

resource "google_kms_key_ring" "tfstate" {
  name       = "zkpay-tfstate"
  location   = var.region
  project    = var.project_id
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
  project                     = var.project_id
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
# Dedicated Workload Identity Federation pools (SEC-07, D-151, D-182)
# Separate pools ensure PR tokens can only run read-only plans and never deploy.
# ---------------------------------------------------------------------------

resource "google_iam_workload_identity_pool" "plan" {
  project                   = var.project_id
  workload_identity_pool_id = "github-plan"
  display_name              = "GitHub Actions PR Plan"
  description               = "Read-only OIDC pool for zkpaycc/app PR Terraform plans."
  depends_on                = [google_project_service.ci_apis]
}

resource "google_iam_workload_identity_pool_provider" "github_plan" {
  project                            = var.project_id
  workload_identity_pool_id          = google_iam_workload_identity_pool.plan.workload_identity_pool_id
  workload_identity_pool_provider_id = "github-oidc"
  display_name                       = "GitHub OIDC (PR Plan)"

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

  attribute_condition = "assertion.repository == '${var.github_repository}' && assertion.repository_owner == '${var.github_repository_owner}' && assertion.event_name == 'pull_request'"
}

resource "google_iam_workload_identity_pool" "deploy" {
  project                   = var.project_id
  workload_identity_pool_id = "github-deploy"
  display_name              = "GitHub Actions Live Deploy"
  description               = "Strict main-branch OIDC pool for live CD deploys and actor-gated Terraform apply (D-151, D-182)."
  depends_on                = [google_project_service.ci_apis]
}

resource "google_iam_workload_identity_pool_provider" "github_deploy" {
  project                            = var.project_id
  workload_identity_pool_id          = google_iam_workload_identity_pool.deploy.workload_identity_pool_id
  workload_identity_pool_provider_id = "github-oidc"
  display_name                       = "GitHub OIDC (Live Deploy)"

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

  attribute_condition = "assertion.repository == '${var.github_repository}' && ((assertion.event_name == 'workflow_dispatch' && assertion.ref == 'refs/heads/main' && (assertion.workflow_ref == '${var.terraform_workflow_ref}' || assertion.workflow_ref == '${var.cd_workflow_ref}') && assertion.actor_id in ${local.actor_cel_list}) || (assertion.event_name == 'workflow_run' && assertion.workflow_ref == '${var.cd_workflow_ref}'))"
}

# ---------------------------------------------------------------------------
# CI Service Accounts (zero user-managed keys; WIF impersonation only)
# ---------------------------------------------------------------------------

resource "google_service_account" "tf_plan" {
  project      = var.project_id
  account_id   = "zkpay-tf-plan"
  display_name = "zkpay Terraform Read-Only Plan SA"
  depends_on   = [google_project_service.ci_apis]
}

resource "google_service_account" "tf_apply" {
  project      = var.project_id
  account_id   = "zkpay-tf-apply"
  display_name = "zkpay Terraform Apply SA"
  depends_on   = [google_project_service.ci_apis]
}

resource "google_service_account" "cd_deploy" {
  project      = var.project_id
  account_id   = "zkpay-cd-deploy"
  display_name = "zkpay CD Deploy SA"
  depends_on   = [google_project_service.ci_apis]
}

# WIF bindings (PR pool -> read-only plan SA; deploy pool -> apply & CD SAs)

resource "google_service_account_iam_member" "wif_tf_plan" {
  service_account_id = google_service_account.tf_plan.name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.plan.name}/attribute.repository/${var.github_repository}"
}

resource "google_service_account_iam_member" "wif_tf_apply" {
  service_account_id = google_service_account.tf_apply.name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.deploy.name}/attribute.repository/${var.github_repository}"
}

resource "google_service_account_iam_member" "wif_cd_deploy" {
  service_account_id = google_service_account.cd_deploy.name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.deploy.name}/attribute.repository/${var.github_repository}"
}

# State bucket permissions

resource "google_storage_bucket_iam_member" "tf_plan_state_viewer" {
  bucket = google_storage_bucket.tfstate.name
  role   = "roles/storage.objectViewer"
  member = "serviceAccount:${google_service_account.tf_plan.email}"
}

resource "google_storage_bucket_iam_member" "tf_plan_state_lock" {
  bucket = google_storage_bucket.tfstate.name
  role   = "roles/storage.objectAdmin"
  member = "serviceAccount:${google_service_account.tf_plan.email}"
}

resource "google_storage_bucket_iam_member" "tf_apply_state" {
  bucket = google_storage_bucket.tfstate.name
  role   = "roles/storage.objectAdmin"
  member = "serviceAccount:${google_service_account.tf_apply.email}"
}

# Project IAM permissions

resource "google_project_iam_member" "tf_plan_viewer" {
  project = var.project_id
  role    = "roles/viewer"
  member  = "serviceAccount:${google_service_account.tf_plan.email}"
}

resource "google_project_iam_member" "tf_apply_roles" {
  for_each = local.tf_apply_roles

  project = var.project_id
  role    = each.value
  member  = "serviceAccount:${google_service_account.tf_apply.email}"
}

resource "google_project_iam_member" "cd_deploy_ar_writer" {
  project = var.project_id
  role    = "roles/artifactregistry.writer"
  member  = "serviceAccount:${google_service_account.cd_deploy.email}"
}

resource "google_project_iam_member" "cd_deploy_run_developer" {
  project = var.project_id
  role    = "roles/run.developer"
  member  = "serviceAccount:${google_service_account.cd_deploy.email}"
}
