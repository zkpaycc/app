variable "ci_project_id" {
  description = "Google Cloud project holding Terraform state and GitHub Actions Workload Identity Federation pools."
  type        = string
}

variable "staging_project_id" {
  description = "Google Cloud project ID for the staging environment (testnets only)."
  type        = string
}

variable "production_project_id" {
  description = "Google Cloud project ID for the production environment."
  type        = string
}

variable "region" {
  description = "Primary Google Cloud region for Terraform state storage and KMS."
  type        = string
  default     = "us-central1"
}

variable "github_repository" {
  description = "GitHub repository in owner/repo format allowed to federate into GCP."
  type        = string
  default     = "zkpaycc/app"
}

variable "github_repository_owner" {
  description = "GitHub organization/owner allowed by the OIDC issuer condition."
  type        = string
  default     = "zkpaycc"
}

variable "terraform_workflow_ref" {
  description = "Full GitHub workflow_ref permitted to apply Terraform in production (SEC-07, D-151)."
  type        = string
  default     = "zkpaycc/app/.github/workflows/terraform.yml@refs/heads/main"
}

variable "cd_workflow_ref" {
  description = "Full GitHub workflow_ref permitted to deploy backend containers (SEC-07, D-151)."
  type        = string
  default     = "zkpaycc/app/.github/workflows/cd.yml@refs/heads/main"
}

variable "authorized_prod_actor_ids" {
  description = "Numeric GitHub actor IDs permitted to trigger production Terraform apply or CD deploys (D-151)."
  type        = list(string)

  validation {
    condition     = length(var.authorized_prod_actor_ids) > 0
    error_message = "At least one authorized GitHub actor_id must be configured for production WIF conditions."
  }
}

variable "state_bucket_name" {
  description = "Globally unique GCS bucket name for Terraform remote state (versioned, CMEK-encrypted)."
  type        = string
}

variable "labels" {
  description = "Common labels applied to bootstrap resources."
  type        = map(string)
  default = {
    project    = "zkpay"
    managed_by = "terraform"
    stack      = "bootstrap"
  }
}
