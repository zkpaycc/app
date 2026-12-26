variable "project_id" {
  description = "Google Cloud project ID for this environment."
  type        = string
}

variable "environment" {
  description = "Deployment environment label (live)."
  type        = string
}

variable "api_hostname" {
  description = "Public API FQDN monitored by external uptime checks."
  type        = string
}

variable "pay_hostname" {
  description = "Public hosted checkout FQDN monitored by external uptime checks."
  type        = string
}

variable "monitor_worker_pool_name" {
  description = "Cloud Run worker pool name for `monitor`."
  type        = string
}

variable "worker_pool_name" {
  description = "Cloud Run worker pool name for `worker` (sweeper + relay)."
  type        = string
}

variable "postgres_instance_name" {
  description = "Cloud SQL PostgreSQL 18 instance name for resource alerts."
  type        = string
}

variable "valkey_instance_id" {
  description = "Short ID of the Memorystore for Valkey instance, without its project and location."
  type        = string
}

variable "pager_email" {
  description = "On-call pager notification email address for `page`-severity alerts."
  type        = string
}

variable "team_email" {
  description = "Team notification email address for `ticket`-severity alerts."
  type        = string
}

variable "runbook_base_url" {
  description = "Where the runbooks are. Every alert that wakes somebody links one."
  type        = string
  default     = "https://github.com/zkpaycc/docs/blob/main/operations/runbooks"
}

variable "postgres_max_connections_alert_threshold" {
  description = "How many open Postgres connections raise an alert."
  type        = number
  default     = 80
}

variable "valkey_has_replicas" {
  description = "Whether Valkey has replicas, which can fall behind."
  type        = bool
  default     = false
}
