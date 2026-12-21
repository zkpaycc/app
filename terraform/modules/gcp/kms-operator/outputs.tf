output "keyring_id" {
  description = "Cloud KMS keyring resource ID."
  value       = google_kms_key_ring.operators.id
}

output "evm_operator_key_id" {
  description = "Cloud KMS CryptoKey ID for the EVM (and EIP-712 webhook) secp256k1 HSM key."
  value       = google_kms_crypto_key.evm_operator.id
}

output "sui_operator_key_id" {
  description = "Cloud KMS CryptoKey ID for the Sui secp256k1 HSM key."
  value       = google_kms_crypto_key.sui_operator.id
}

output "solana_operator_key_id" {
  description = "Cloud KMS CryptoKey ID for the Solana Ed25519 software key."
  value       = google_kms_crypto_key.solana_operator.id
}

output "cloudsql_cmek_key_id" {
  description = "Cloud KMS symmetric CMEK key ID for Cloud SQL PostgreSQL encryption."
  value       = google_kms_crypto_key.cloudsql_cmek.id
}
