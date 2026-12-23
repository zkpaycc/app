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

variable "optional_secrets" {
  description = "Optional Secret Manager secrets to provision when those integrations are enabled (rpc-config-json, notify-mail-api-key, scam-intel-api-key)."
  type        = list(string)
  default     = []

  validation {
    condition = alltrue([
      for s in var.optional_secrets : contains(["rpc-config-json", "notify-mail-api-key", "scam-intel-api-key"], s)
    ])
    error_message = "optional_secrets entries must be in [rpc-config-json, notify-mail-api-key, scam-intel-api-key]."
  }
}

variable "labels" {
  description = "Common labels applied to data resources."
  type        = map(string)
  default     = {}
}
