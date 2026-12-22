variable "project_id" {
  description = "Google Cloud project ID for production."
  type        = string
}

variable "region" {
  description = "Google Cloud region for production."
  type        = string
  default     = "us-central1"
}

variable "cd_deploy_service_account_email" {
  description = "Production CD deploy service account email created by terraform/bootstrap."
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
  description = "Production root domain."
  type        = string
  default     = "zkpay.cc"
}

variable "pos_hostname" {
  description = "Optional POS PWA FQDN (null until M5 DASH-10 launches)."
  type        = string
  default     = null
}

variable "bootstrap_app_image_tag" {
  description = "Initial immutable version-tagged image (CD owns subsequent tags)."
  type        = string
  default     = "v2.0.0-bootstrap"
}

variable "enabled_networks" {
  description = "Production CAIP-2 list: 3 focused launch EVM mainnets (Ethereum, Base, BNB Smart Chain) + Solana mainnet + Sui mainnet (D-178)."
  type        = string
  default     = "eip155:1,eip155:8453,eip155:56,solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp,sui:mainnet"
}

variable "issuance_closed_networks" {
  description = "Optional comma-separated CAIP-2 IDs closed to new payment registration while detection/sweeping continues."
  type        = string
  default     = ""
}

variable "postgres_tier" {
  description = "Cloud SQL PostgreSQL 18 machine tier for production (revised by TEST-08 load tests)."
  type        = string
  default     = "db-custom-4-15360"
}

variable "valkey_node_type" {
  description = "Memorystore for Valkey node type for production (revised by TEST-08 load tests)."
  type        = string
  default     = "STANDARD_SMALL"
}

variable "api_min_instances" {
  description = "Minimum warm instances for stateless Cloud Run `api` in production."
  type        = number
  default     = 2
}

variable "api_max_instances" {
  description = "Maximum autoscaled instances for stateless Cloud Run `api` in production."
  type        = number
  default     = 20
}

variable "aop_client_cert_pem" {
  description = "PEM client certificate for Cloudflare Authenticated Origin Pulls (mTLS to GCP ALB)."
  type        = string
  default     = null
}

variable "aop_client_key_pem" {
  description = "PEM private key for Cloudflare Authenticated Origin Pulls."
  type        = string
  sensitive   = true
  default     = null
}

variable "aop_ca_cert_pem" {
  description = "PEM CA certificate for GCP ALB mTLS verification of Cloudflare AOP."
  type        = string
  default     = null
}

variable "pager_email" {
  description = "On-call pager email address for production page-severity alerts."
  type        = string
}

variable "team_email" {
  description = "Team notification email address for production ticket-severity alerts."
  type        = string
}

variable "additional_rate_limit_hostnames" {
  description = "Additional API hostnames in the shared zkpay.cc Cloudflare zone protected by the production edge IP rate-limit ruleset."
  type        = list(string)
  default     = ["api.staging.zkpay.cc"]
}

variable "kms_webhook_key_names" {
  description = "Optional ordered list of Cloud KMS CryptoKeyVersion paths for zero-downtime webhook key rotation."
  type        = list(string)
  default     = []
}
