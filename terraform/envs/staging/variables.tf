variable "project_id" {
  description = "Google Cloud project ID for staging (testnets only)."
  type        = string
}

variable "region" {
  description = "Google Cloud region for staging."
  type        = string
  default     = "us-central1"
}

variable "cd_deploy_service_account_email" {
  description = "Staging CD deploy service account email created by terraform/bootstrap (granted serviceAccountUser on runtime SAs)."
  type        = string
}

variable "cloudflare_account_id" {
  description = "Cloudflare account ID."
  type        = string
}

variable "cloudflare_zone_id" {
  description = "Cloudflare zone ID for zkpay.cc."
  type        = string
}

variable "root_domain" {
  description = "Staging base domain."
  type        = string
  default     = "staging.zkpay.cc"
}

variable "bootstrap_app_image_tag" {
  description = "Initial immutable version-tagged image (CD owns subsequent tags)."
  type        = string
  default     = "v2.0.0-staging-bootstrap"
}

variable "enabled_networks" {
  description = "Testnet-only CAIP-2 list for staging (D-178: 3 EVM staging testnets + Solana devnet + Sui testnet)."
  type        = string
  default     = "eip155:11155111,eip155:84532,eip155:97,solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1,sui:testnet"
}

variable "issuance_closed_networks" {
  description = "Optional comma-separated CAIP-2 IDs closed to new payment registration."
  type        = string
  default     = ""
}

variable "postgres_tier" {
  description = "Cloud SQL PostgreSQL 18 machine tier for staging."
  type        = string
  default     = "db-custom-2-7680"
}

variable "valkey_node_type" {
  description = "Memorystore for Valkey node type for staging."
  type        = string
  default     = "STANDARD_SMALL"
}

variable "aop_client_cert_pem" {
  description = "Optional PEM client cert for Cloudflare Authenticated Origin Pulls."
  type        = string
  default     = null
}

variable "aop_client_key_pem" {
  description = "Optional PEM private key for Cloudflare Authenticated Origin Pulls."
  type        = string
  sensitive   = true
  default     = null
}

variable "aop_ca_cert_pem" {
  description = "Optional PEM CA certificate for GCP ALB mTLS verification of Cloudflare AOP."
  type        = string
  default     = null
}

variable "pager_email" {
  description = "Alert notification email for staging page-severity alerts."
  type        = string
}

variable "team_email" {
  description = "Alert notification email for staging ticket-severity alerts."
  type        = string
}

variable "manage_edge_rate_limits" {
  description = "Set true only if staging uses its own dedicated Cloudflare zone; leave false when sharing zkpay.cc (production owns the shared http_ratelimit ruleset covering both production and staging)."
  type        = bool
  default     = false
}

variable "kms_webhook_key_names" {
  description = "Optional ordered list of Cloud KMS CryptoKeyVersion paths for zero-downtime webhook key rotation in staging."
  type        = list(string)
  default     = []
}
