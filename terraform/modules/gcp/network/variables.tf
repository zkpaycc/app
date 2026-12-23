variable "project_id" {
  description = "Google Cloud project ID for this environment."
  type        = string
}

variable "region" {
  description = "Google Cloud region for the VPC subnet."
  type        = string
}

variable "environment" {
  description = "Deployment environment label (live)."
  type        = string
}

variable "cloudrun_subnet_cidr" {
  description = "CIDR block for the Cloud Run Direct VPC egress subnet."
  type        = string
  default     = "10.10.0.0/20"
}

variable "psa_prefix_length" {
  description = "Prefix length for Private Services Access (Cloud SQL)."
  type        = number
  default     = 20
}
