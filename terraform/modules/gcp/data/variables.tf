variable "project_id" {
  description = "Google Cloud project ID for this environment."
  type        = string
}

variable "region" {
  description = "Google Cloud region for Cloud SQL and Memorystore for Valkey."
  type        = string
}

variable "environment" {
  description = "Deployment environment label (live)."
  type        = string
}

variable "vpc_id" {
  description = "VPC network resource ID."
  type        = string
}

variable "psa_connection_id" {
  description = "Private Services Access peering anchor (used in depends_on)."
  type        = string
}

variable "memorystore_psc_policy_id" {
  description = "PSC service connection policy anchor for Memorystore for Valkey."
  type        = string
}

variable "cloudsql_cmek_key_id" {
  description = "Cloud KMS symmetric CMEK key ID for Cloud SQL disk encryption."
  type        = string
}

variable "postgres_tier" {
  description = "Cloud SQL machine tier (e.g. db-custom-1-3840)."
  type        = string
}

variable "postgres_availability_type" {
  description = "Cloud SQL availability type: REGIONAL (HA) or ZONAL."
  type        = string
  default     = "REGIONAL"
}

variable "postgres_deletion_protection" {
  description = "Enable Terraform and GCP deletion protection on Cloud SQL."
  type        = bool
  default     = true
}

variable "valkey_node_type" {
  description = "Memorystore for Valkey node type (e.g. SHARED_CORE_NANO, STANDARD_SMALL, HIGHMEM_MEDIUM)."
  type        = string
  default     = "STANDARD_SMALL"
}

variable "valkey_replica_count" {
  description = "Number of read/failover replicas per shard (1 = cross-zone HA failover, OPS-04)."
  type        = number
  default     = 1
}

variable "valkey_deletion_protection" {
  description = "Enable deletion protection on Memorystore for Valkey."
  type        = bool
  default     = true
}

variable "service_account_emails" {
  description = "Map of runtime role names (api, monitor, worker, migrate) to service account emails for per-role Secret Manager IAM."
  type = object({
    api     = string
    monitor = string
    worker  = string
    migrate = string
  })
}

variable "rpc_config_json" {
  description = "RPC providers per network. Each auth variable a provider names gets a Secret Manager secret."
  type        = string

  validation {
    condition = alltrue(flatten([
      for providers in values(jsondecode(var.rpc_config_json).networks) : [
        for provider in providers : can(regex("^[A-Z][A-Z0-9_]*_G?RPC_AUTH(_[0-9]+)?$", provider.auth)) if can(provider.auth)
      ]
    ]))
    error_message = "A provider's auth must be a variable such as SOLANA_RPC_AUTH, SOLANA_GRPC_AUTH or SOLANA_GRPC_AUTH_2."
  }
}

variable "labels" {
  description = "Common labels applied to data resources."
  type        = map(string)
  default     = {}
}
