variable "project_id" {
  description = "Google Cloud project ID for this environment."
  type        = string
}

variable "region" {
  description = "Google Cloud region of the Cloud Run `api` service."
  type        = string
}

variable "environment" {
  description = "Deployment environment label (live)."
  type        = string
}

variable "api_hostname" {
  description = "FQDN served by the Global External Application Load Balancer (e.g. api.zkpay.cc)."
  type        = string
}

variable "api_service_name" {
  description = "Cloud Run v2 service name for `api`."
  type        = string
}

variable "api_origin_address_self_link" {
  description = "Self link of the global static IPv4 address reserved in modules/gcp/network."
  type        = string
}

variable "cloudflare_ipv4_cidrs" {
  description = "Cloudflare IPv4 CIDR ranges from modules/cloudflare-edge (used in Cloud Armor allowlist)."
  type        = list(string)
}

variable "cloudflare_ipv6_cidrs" {
  description = "Cloudflare IPv6 CIDR ranges from modules/cloudflare-edge (used in Cloud Armor allowlist)."
  type        = list(string)
}

variable "aop_ca_cert_pem" {
  description = "PEM CA certificate that signs the client certificate Cloudflare presents to the load balancer."
  type        = string
}

variable "log_retention_days" {
  description = "Cloud Logging retention window in days for ALB access logs (OPS-02)."
  type        = number
  default     = 90
}

variable "labels" {
  description = "Common labels applied to edge resources."
  type        = map(string)
  default     = {}
}
