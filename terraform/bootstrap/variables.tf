variable "project_id" {
  description = "Google Cloud project ID holding Terraform state and the unified zkpay stack (D-182)."
  type        = string
}

variable "region" {
  description = "Primary Google Cloud region for Terraform state storage and KMS."
  type        = string
  default     = "us-central1"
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
