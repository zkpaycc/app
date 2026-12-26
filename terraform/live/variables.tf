variable "project_id" {
  description = "Google Cloud project ID for the unified zkpay stack (D-182)."
  type        = string
}

variable "region" {
  description = "Google Cloud region."
  type        = string
}

variable "root_domain" {
  description = "Canonical root domain. The Cloudflare zone and account are looked up from it."
  type        = string
}

variable "pos_hostname" {
  description = "Optional POS PWA FQDN (null until M5 DASH-10 launches)."
  type        = string
  default     = null
}

variable "manage_apex_homepage" {
  description = "Whether the root domain points to the homepage project of the web repo."
  type        = bool
  default     = false
}

variable "support_inbox" {
  description = "Inbox that gets the mail to support@<root_domain>."
  type        = string
  default     = null
}

variable "manage_support_mail" {
  description = "Whether Cloudflare handles the root domain's mail."
  type        = bool
  default     = false
}

variable "dmarc_report_address" {
  description = "Address that gets the reports of other mail servers about mail from the root domain, without mailto:."
  type        = string
  default     = null
}

variable "bootstrap_app_image_tag" {
  description = "Immutable backend image tag used only when Terraform creates or replaces a workload (CD owns the tag afterwards). Set it to a release that is in Artifact Registry and supports every deployed role."
  type        = string
}

variable "network_env" {
  description = "Runtime network guard: 'testnet' during Phase-1 testnet burn-in, 'all' once Phase-2 mainnets + testnets run together (D-175, D-180, D-182)."
  type        = string
  default     = "testnet"

  validation {
    condition     = contains(["testnet", "mainnet", "all"], var.network_env)
    error_message = "network_env must be one of testnet, mainnet, or all."
  }
}

variable "enabled_networks" {
  description = "Active CAIP-2 networks served by the unified stack (Phase 1: 5 launch testnets; Phase 2: 5 mainnets + 5 testnets, D-178, D-182)."
  type        = string
  default     = "eip155:11155111,eip155:84532,eip155:97,solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1,sui:testnet"
}

variable "sweeper_daily_gas_caps" {
  description = "The most that the operator wallet may spend on gas per network and UTC day, in the smallest unit."
  type        = map(string)
  default = {
    "eip155:11155111"                         = "100000000000000000" # 0.1 ETH
    "eip155:84532"                            = "10000000000000000"  # 0.01 ETH
    "eip155:97"                               = "100000000000000000" # 0.1 BNB
    "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1" = "250000000"          # 0.25 SOL
    "sui:testnet"                             = "1000000000"         # 1 SUI
  }
}

variable "issuance_closed_networks" {
  description = "Optional comma-separated CAIP-2 IDs closed to new payment registration."
  type        = string
  default     = ""
}

variable "postgres_tier" {
  description = "Cloud SQL PostgreSQL 18 machine tier (db-custom-1-3840 in Phase 1; promote to db-custom-4-15360 for Phase 2)."
  type        = string
  default     = "db-custom-1-3840"
}

variable "postgres_availability_type" {
  description = "Cloud SQL availability type: ZONAL in Phase 1, REGIONAL HA in Phase 2."
  type        = string
  default     = "ZONAL"
}

variable "valkey_node_type" {
  description = "Memorystore for Valkey node type (SHARED_CORE_NANO in Phase 1; STANDARD_SMALL in Phase 2, D-181)."
  type        = string
  default     = "SHARED_CORE_NANO"
}

variable "valkey_replica_count" {
  description = "Memorystore for Valkey replicas per shard (0 in Phase 1; 1 cross-zone HA replica in Phase 2)."
  type        = number
  default     = 0
}

variable "deletion_protection" {
  description = "Enable deletion protection across Cloud SQL, Valkey, and Cloud Run (set true before Phase-2 mainnet launch)."
  type        = bool
  default     = false
}

variable "api_min_instances" {
  description = "Minimum warm instances for stateless Cloud Run `api`."
  type        = number
  default     = 1
}

variable "api_max_instances" {
  description = "Maximum autoscaled instances for stateless Cloud Run `api`."
  type        = number
  default     = 10
}

variable "pager_email" {
  description = "On-call notification email for page-severity alerts."
  type        = string
}

variable "team_email" {
  description = "Team notification email for ticket-severity alerts."
  type        = string
}

variable "quota_contact_email" {
  description = "Google account that may change quotas in this project. Google writes to it about the signing quota."
  type        = string
}

variable "kms_webhook_key_names" {
  description = "Optional ordered list of Cloud KMS CryptoKeyVersion paths for zero-downtime webhook key rotation."
  type        = list(string)
  default     = []
}

variable "cloudbuild_github_connection_name" {
  description = "Cloud Build 2nd-gen GitHub connection name in var.region (set once the one-time GitHub App OAuth connection exists, D-185)."
  type        = string
  default     = null
}

variable "cloudbuild_github_repository" {
  description = "GitHub repository connected to Cloud Build for approved main-branch rollouts."
  type        = string
  default     = "zkpaycc/app"
}

variable "cloudbuild_approval_emails" {
  description = "Recipient emails for GCP Application Integration Cloud Build PENDING approval emails (defaults to [var.team_email])."
  type        = list(string)
  default     = null
}
