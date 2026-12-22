# =============================================================================
# Operator Signing Keys & CMEK in Cloud KMS (D-137, D-167, SWP-03)
#
# Strict least-privilege IAM:
# - `sweeper` SA: roles/cloudkms.signer + roles/cloudkms.publicKeyViewer on EVM,
#   Sui, and Solana operator keys.
# - `relay` SA: roles/cloudkms.signer + roles/cloudkms.publicKeyViewer on EVM
#   operator key ONLY (for EIP-712 webhook signatures, D-60).
# - `api` and `monitor` SAs: ZERO Cloud KMS permissions.
# - No human holds roles/cloudkms.signer on operator keys.
# =============================================================================

locals {
  name_prefix = var.environment == "live" ? "zkpay" : "zkpay-${var.environment}"
}

resource "google_kms_key_ring" "operators" {
  project  = var.project_id
  name     = "${local.name_prefix}-operators"
  location = var.region
}

# EVM operator key: secp256k1 at HSM protection level (signs eip155 sweeps + EIP-712 webhooks)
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

# Sui operator key: dedicated secp256k1 HSM key (isolated gas coins & nonce/object state)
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

# Solana operator key: Ed25519 at SOFTWARE protection level (the only level Cloud KMS offers Ed25519; D-137)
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

# Symmetric CMEK key for Cloud SQL PostgreSQL 18 disk encryption (OPS-03)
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

# ---------------------------------------------------------------------------
# Strict IAM bindings: sweeper SA on all 3 operator keys; relay SA on EVM only
# ---------------------------------------------------------------------------

locals {
  sweeper_keys = {
    evm    = google_kms_crypto_key.evm_operator.id
    sui    = google_kms_crypto_key.sui_operator.id
    solana = google_kms_crypto_key.solana_operator.id
  }
}

resource "google_kms_crypto_key_iam_member" "sweeper_signer" {
  for_each = local.sweeper_keys

  crypto_key_id = each.value
  role          = "roles/cloudkms.signer"
  member        = "serviceAccount:${var.sweeper_service_account_email}"
}

resource "google_kms_crypto_key_iam_member" "sweeper_pubkey_viewer" {
  for_each = local.sweeper_keys

  crypto_key_id = each.value
  role          = "roles/cloudkms.publicKeyViewer"
  member        = "serviceAccount:${var.sweeper_service_account_email}"
}

resource "google_kms_crypto_key_iam_member" "relay_evm_signer" {
  crypto_key_id = google_kms_crypto_key.evm_operator.id
  role          = "roles/cloudkms.signer"
  member        = "serviceAccount:${var.relay_service_account_email}"
}

resource "google_kms_crypto_key_iam_member" "relay_evm_pubkey_viewer" {
  crypto_key_id = google_kms_crypto_key.evm_operator.id
  role          = "roles/cloudkms.publicKeyViewer"
  member        = "serviceAccount:${var.relay_service_account_email}"
}
