locals {
  name_prefix = var.environment == "live" ? "zkpay" : "zkpay-${var.environment}"
}

resource "google_kms_key_ring" "operators" {
  project  = var.project_id
  name     = "${local.name_prefix}-operators"
  location = var.region
}

# Signs EVM sweeps, and the webhooks of every network.
resource "google_kms_crypto_key" "evm_operator" {
  name     = "evm-operator-secp256k1"
  key_ring = google_kms_key_ring.operators.id
  purpose  = "ASYMMETRIC_SIGN"
  labels   = merge(var.labels, { family = "eip155", role = "operator" })

  version_template {
    algorithm        = "EC_SIGN_SECP256K1_SHA256"
    protection_level = "HSM"
  }

  lifecycle {
    prevent_destroy = true
  }
}

resource "google_kms_crypto_key" "sui_operator" {
  name     = "sui-operator-secp256k1"
  key_ring = google_kms_key_ring.operators.id
  purpose  = "ASYMMETRIC_SIGN"
  labels   = merge(var.labels, { family = "sui", role = "operator" })

  version_template {
    algorithm        = "EC_SIGN_SECP256K1_SHA256"
    protection_level = "HSM"
  }

  lifecycle {
    prevent_destroy = true
  }
}

# Cloud KMS has Ed25519 in software only.
resource "google_kms_crypto_key" "solana_operator" {
  name     = "solana-operator-ed25519"
  key_ring = google_kms_key_ring.operators.id
  purpose  = "ASYMMETRIC_SIGN"
  labels   = merge(var.labels, { family = "solana", role = "operator" })

  version_template {
    algorithm        = "EC_SIGN_ED25519"
    protection_level = "SOFTWARE"
  }

  lifecycle {
    prevent_destroy = true
  }
}

resource "google_kms_crypto_key" "cloudsql_cmek" {
  name            = "cloudsql-postgres-cmek"
  key_ring        = google_kms_key_ring.operators.id
  purpose         = "ENCRYPT_DECRYPT"
  rotation_period = "7776000s" # 90 days
  labels          = merge(var.labels, { role = "cloudsql-cmek" })

  lifecycle {
    prevent_destroy = true
  }
}

# Up to 30 signatures a second for webhooks (RELAY_SIGNATURES_PER_SECOND) and 20 for sweeps.
# Google counts tokens, 4,500 for each: https://docs.cloud.google.com/kms/quotas
resource "google_cloud_quotas_quota_preference" "hsm_signatures" {
  parent        = "projects/${var.project_id}"
  service       = "cloudkms.googleapis.com"
  quota_id      = "HsmTokensUsagePerMinutePerProjectPerRegion"
  dimensions    = { region = var.region }
  contact_email = var.quota_contact_email
  justification = "Our service signs its webhooks and transactions with secp256k1 HSM keys, up to 50 times a second at 4,500 tokens each."

  quota_config {
    preferred_value = (30 + 20) * 4500 * 60
  }
}

locals {
  operator_keys = {
    evm    = google_kms_crypto_key.evm_operator.id
    sui    = google_kms_crypto_key.sui_operator.id
    solana = google_kms_crypto_key.solana_operator.id
  }
}

resource "google_kms_crypto_key_iam_member" "worker_signer" {
  for_each = local.operator_keys

  crypto_key_id = each.value
  role          = "roles/cloudkms.signer"
  member        = "serviceAccount:${var.worker_service_account_email}"
}

resource "google_kms_crypto_key_iam_member" "worker_pubkey_viewer" {
  for_each = local.operator_keys

  crypto_key_id = each.value
  role          = "roles/cloudkms.publicKeyViewer"
  member        = "serviceAccount:${var.worker_service_account_email}"
}
