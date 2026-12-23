locals {
  bootstrap_apis = toset([
    "cloudkms.googleapis.com",
    "cloudresourcemanager.googleapis.com",
    "storage.googleapis.com",
  ])
}

moved {
  from = google_project_service.ci_apis["cloudkms.googleapis.com"]
  to   = google_project_service.bootstrap_apis["cloudkms.googleapis.com"]
}

moved {
  from = google_project_service.ci_apis["cloudresourcemanager.googleapis.com"]
  to   = google_project_service.bootstrap_apis["cloudresourcemanager.googleapis.com"]
}

moved {
  from = google_project_service.ci_apis["storage.googleapis.com"]
  to   = google_project_service.bootstrap_apis["storage.googleapis.com"]
}

resource "google_project_service" "bootstrap_apis" {
  for_each = local.bootstrap_apis

  project            = var.project_id
  service            = each.value
  disable_on_destroy = false
}

# ---------------------------------------------------------------------------
# CMEK-encrypted, versioned GCS bucket for Terraform remote state (OPS-01)
# Zero GitHub WIF pools or CI service accounts exist: backend CD runs inside
# GCP Cloud Build (approval_required = true) and Terraform runs locally via
# Google-2FA keyless ADC (D-185).
# ---------------------------------------------------------------------------

data "google_storage_project_service_account" "gcs_account" {
  project    = var.project_id
  depends_on = [google_project_service.bootstrap_apis]
}

resource "google_kms_key_ring" "tfstate" {
  name       = "zkpay-tfstate"
  location   = var.region
  project    = var.project_id
  depends_on = [google_project_service.bootstrap_apis]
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
