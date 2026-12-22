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
# Artifact-only Workload Identity Federation pool (SEC-07, D-185)
# GitHub Actions may only build and push immutable images to Artifact Registry.
# Live Cloud Run rollouts and Terraform applies run exclusively via local
# Google-2FA-gated keyless gcloud OAuth sessions.
# ---------------------------------------------------------------------------

resource "google_iam_workload_identity_pool" "deploy" {
  project                   = var.project_id
  workload_identity_pool_id = "github-deploy"
  display_name              = "GitHub Actions Image Build"
  description               = "Artifact-Registry-only OIDC pool for zkpaycc/app manual main-branch image builds (D-185)."
  depends_on                = [google_project_service.ci_apis]
}

resource "google_iam_workload_identity_pool_provider" "github_deploy" {
  project                            = var.project_id
  workload_identity_pool_id          = google_iam_workload_identity_pool.deploy.workload_identity_pool_id
  workload_identity_pool_provider_id = "github-oidc"
  display_name                       = "GitHub OIDC (Image Build Only)"

  oidc {
    issuer_uri = "https://token.actions.githubusercontent.com"
  }

  attribute_mapping = {
    "google.subject"           = "assertion.sub"
    "attribute.repository"     = "assertion.repository"
    "attribute.repository_own" = "assertion.repository_owner"
    "attribute.ref"            = "assertion.ref"
    "attribute.event_name"     = "assertion.event_name"
    "attribute.workflow_ref"   = "assertion.workflow_ref"
    "attribute.actor_id"       = "assertion.actor_id"
  }

  attribute_condition = "assertion.repository == '${var.github_repository}' && assertion.repository_owner == '${var.github_repository_owner}' && assertion.event_name == 'workflow_dispatch' && assertion.ref == 'refs/heads/main' && assertion.workflow_ref == '${var.cd_workflow_ref}' && assertion.actor_id in ${local.actor_cel_list}"
}

resource "google_service_account" "cd_deploy" {
  project      = var.project_id
  account_id   = "zkpay-cd-deploy"
  display_name = "zkpay CI Image Builder SA (Artifact Registry push only)"
  depends_on   = [google_project_service.ci_apis]
}

resource "google_service_account_iam_member" "wif_cd_deploy" {
  service_account_id = google_service_account.cd_deploy.name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.deploy.name}/attribute.repository/${var.github_repository}"
}

resource "google_project_iam_member" "cd_deploy_ar_writer" {
  project = var.project_id
  role    = "roles/artifactregistry.writer"
  member  = "serviceAccount:${google_service_account.cd_deploy.email}"
}
