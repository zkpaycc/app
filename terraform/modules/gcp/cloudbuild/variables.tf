variable "project_id" {
  description = "Google Cloud project ID."
  type        = string
}

variable "region" {
  description = "Google Cloud region for Cloud Build 2nd-gen connection, trigger, Artifact Registry, and Cloud Run."
  type        = string
}

variable "environment" {
  description = "Environment label (live)."
  type        = string
}

variable "github_connection_name" {
  description = "Existing Cloud Build 2nd-gen GitHub connection name in var.region."
  type        = string
}

variable "github_repository" {
  description = "GitHub repository in owner/repo format (zkpaycc/app)."
  type        = string
  default     = "zkpaycc/app"
}

variable "artifact_registry_repository" {
  description = "Full Artifact Registry Docker repository URL."
  type        = string
}

variable "artifact_registry_repository_id" {
  description = "Artifact Registry Docker repository ID for repo-scoped writer IAM."
  type        = string
}

variable "api_hostname" {
  description = "Public API hostname verified after rollout (api.zkpay.cc)."
  type        = string
}

variable "api_service_name" {
  description = "Cloud Run v2 service name for api."
  type        = string
}

variable "monitor_worker_pool_name" {
  description = "Cloud Run v2 worker pool name for monitor."
  type        = string
}

variable "sweeper_worker_pool_name" {
  description = "Cloud Run v2 worker pool name for sweeper."
  type        = string
}

variable "relay_worker_pool_name" {
  description = "Cloud Run v2 worker pool name for relay."
  type        = string
}

variable "migrate_job_name" {
  description = "Cloud Run v2 job name for expand-only migrations."
  type        = string
}

variable "check_readiness_job_name" {
  description = "Cloud Run v2 job name for worker heartbeat verification."
  type        = string
}

variable "runtime_service_account_emails" {
  description = "Runtime service account emails Cloud Build may attach to Cloud Run revisions."
  type = object({
    api     = string
    monitor = string
    sweeper = string
    relay   = string
    migrate = string
  })
}

variable "docker_cli_image" {
  description = "Pinned Docker CLI image for Cloud Build build/push steps (no :latest or @sha256:)."
  type        = string
  default     = "docker:29.10.2-cli"
}

variable "trivy_image" {
  description = "Pinned Trivy image for CRITICAL vulnerability scanning before push."
  type        = string
  default     = "aquasec/trivy:0.77.0"
}

variable "gcloud_cli_image" {
  description = "Pinned Google Cloud CLI image for Cloud Run rollouts and live verification."
  type        = string
  default     = "gcr.io/google.com/cloudsdktool/google-cloud-cli:596.0.1-slim"
}

variable "approval_notification_emails" {
  description = "Recipient email addresses for native Google Application Integration PENDING approval emails (sent from noreply-application-integration@google.com)."
  type        = list(string)
  default     = []
}

variable "labels" {
  description = "Common labels applied to Cloud Build resources."
  type        = map(string)
  default     = {}
}
