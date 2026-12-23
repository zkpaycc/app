output "keyring_id" {
  description = "Cloud KMS keyring resource ID."
  value       = google_kms_key_ring.operators.id
}

output "evm_operator_key_id" {
  description = "Cloud KMS CryptoKey ID for the EVM (and EIP-712 webhook) secp256k1 HSM key."
  value       = google_kms_crypto_key.evm_operator.id
}

output "evm_operator_key_version_name" {
  description = "Full Cloud KMS CryptoKeyVersion resource path for EVM / EIP-712 AsymmetricSign and GetPublicKey."
  value       = "${google_kms_crypto_key.evm_operator.id}/cryptoKeyVersions/${var.evm_key_version}"

  depends_on = [
    google_kms_crypto_key_iam_member.worker_signer,
    google_kms_crypto_key_iam_member.worker_pubkey_viewer,
  ]
}

output "sui_operator_key_id" {
  description = "Cloud KMS CryptoKey ID for the Sui secp256k1 HSM key."
  value       = google_kms_crypto_key.sui_operator.id
}

output "sui_operator_key_version_name" {
  description = "Full Cloud KMS CryptoKeyVersion resource path for Sui AsymmetricSign and GetPublicKey."
  value       = "${google_kms_crypto_key.sui_operator.id}/cryptoKeyVersions/${var.sui_key_version}"

  depends_on = [
    google_kms_crypto_key_iam_member.worker_signer,
    google_kms_crypto_key_iam_member.worker_pubkey_viewer,
  ]
}

output "solana_operator_key_id" {
  description = "Cloud KMS CryptoKey ID for the Solana Ed25519 software key."
  value       = google_kms_crypto_key.solana_operator.id
}

output "solana_operator_key_version_name" {
  description = "Full Cloud KMS CryptoKeyVersion resource path for Solana AsymmetricSign and GetPublicKey."
  value       = "${google_kms_crypto_key.solana_operator.id}/cryptoKeyVersions/${var.solana_key_version}"

  depends_on = [
    google_kms_crypto_key_iam_member.worker_signer,
    google_kms_crypto_key_iam_member.worker_pubkey_viewer,
  ]
}

output "cloudsql_cmek_key_id" {
  description = "Cloud KMS symmetric CMEK key ID for Cloud SQL PostgreSQL encryption."
  value       = google_kms_crypto_key.cloudsql_cmek.id
}
