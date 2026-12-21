variable "project_id" {
  description = "Google Cloud project ID for this environment."
  type        = string
}

variable "environment" {
  description = "Deployment environment label (staging or production)."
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

variable "postgres_instance_name" {
  description = "Cloud SQL PostgreSQL 18 instance name for resource alerts."
  type        = string
}

variable "valkey_instance_id" {
  description = "Memorystore for Valkey instance ID for memory/eviction alerts."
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
  description = "Base URL pointing to zkpay operational runbooks; every page-severity alert MUST link a runbook (OPS-11)."
  type        = string
  default     = "https://github.com/zkpaycc/docs/blob/main/operations/runbooks"
}
