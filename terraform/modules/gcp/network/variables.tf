variable "project_id" {
  description = "Google Cloud project ID for this environment."
  type        = string
}

variable "region" {
  description = "Google Cloud region for subnets and Cloud NAT."
  type        = string
}

variable "environment" {
  description = "Deployment environment label (staging or production)."
  type        = string
}

variable "cloudrun_subnet_cidr" {
  description = "CIDR block for the Cloud Run Direct VPC egress subnet."
  type        = string
  default     = "10.10.0.0/20"
}

variable "proxy_subnet_cidr" {
  description = "CIDR block for the Smokescreen webhook egress proxy subnet (WH-04)."
  type        = string
  default     = "10.10.16.0/24"
}

variable "psa_prefix_length" {
  description = "Prefix length for Private Services Access (Cloud SQL + Managed Valkey)."
  type        = number
  default     = 20
}

variable "smokescreen_port" {
  description = "TCP port on which the internal Smokescreen webhook proxy listens."
  type        = number
  default     = 4750
}
