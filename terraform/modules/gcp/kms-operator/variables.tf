variable "project_id" {
  description = "Google Cloud project ID for this environment."
  type        = string
}

variable "region" {
  description = "Google Cloud region for the operator Cloud KMS keyring."
  type        = string
}

variable "environment" {
  description = "Deployment environment label (live)."
  type        = string
}

variable "worker_service_account_email" {
  description = "Runtime service account email for `worker` (granted roles/cloudkms.signer on EVM, Sui, and Solana operator keys)."
  type        = string
}

variable "quota_contact_email" {
  description = "Google account that may change quotas in this project. Google writes to it about the signing quota."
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
