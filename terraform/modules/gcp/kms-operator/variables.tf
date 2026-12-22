variable "project_id" {
  description = "Google Cloud project ID for this environment."
  type        = string
}

variable "region" {
  description = "Google Cloud region for the operator Cloud KMS keyring."
  type        = string
}

variable "environment" {
  description = "Deployment environment label (staging or production)."
  type        = string
}

variable "sweeper_service_account_email" {
  description = "Runtime service account email for `sweeper` (granted roles/cloudkms.signer on EVM, Sui, and Solana operator keys)."
  type        = string
}

variable "relay_service_account_email" {
  description = "Runtime service account email for `relay` (granted roles/cloudkms.signer on the EVM key ONLY for EIP-712 webhook signing, D-60/D-167)."
  type        = string
}

variable "labels" {
  description = "Common labels applied to KMS keys."
  type        = map(string)
  default     = {}
}

variable "evm_key_version" {
  description = "Active Cloud KMS CryptoKeyVersion number for the EVM / EIP-712 webhook operator key."
  type        = string
  default     = "1"
}

variable "sui_key_version" {
  description = "Active Cloud KMS CryptoKeyVersion number for the Sui operator key."
  type        = string
  default     = "1"
}

variable "solana_key_version" {
  description = "Active Cloud KMS CryptoKeyVersion number for the Solana operator key."
  type        = string
  default     = "1"
}
