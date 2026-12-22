variable "project_id" {
  description = "Google Cloud project ID for this environment."
  type        = string
}

variable "region" {
  description = "Google Cloud region for Cloud Run services, worker pools, jobs, and Smokescreen proxy."
  type        = string
}

variable "environment" {
  description = "Deployment environment label (staging or production)."
  type        = string
}

variable "vpc_name" {
  description = "VPC network name for Cloud Run Direct VPC egress."
  type        = string
}

variable "cloudrun_subnet_name" {
  description = "Cloud Run Direct VPC egress subnetwork name."
  type        = string
}

variable "smokescreen_subnet_id" {
  description = "Internal subnetwork ID for the Smokescreen webhook egress proxy (WH-04)."
  type        = string
}

variable "smokescreen_port" {
  description = "TCP port on which the internal Smokescreen webhook egress proxy listens."
  type        = number
  default     = 4750
}

variable "smokescreen_target_size" {
  description = "Number of Smokescreen SSRF proxy instances in the managed instance group."
  type        = number
  default     = 1
}

variable "deletion_protection" {
  description = "Enable Cloud Run service, worker pool, and job deletion protection."
  type        = bool
  default     = false
}

variable "smokescreen_image" {
  description = "Explicitly version-tagged Smokescreen container image (no :latest and no @sha256)."
  type        = string
  default     = "ghcr.io/stripe/smokescreen:v1.0.1"

  validation {
    condition     = !endswith(var.smokescreen_image, ":latest") && !can(regex("@sha256:", var.smokescreen_image))
    error_message = "Container images must use an explicit version tag (never :latest or @sha256 digest, D-177)."
  }
}

variable "bootstrap_app_image_tag" {
  description = "Initial version-tagged backend image used on first Terraform create; CD owns subsequent image tags via lifecycle ignore_changes (D-177)."
  type        = string
  default     = "v2.0.7-bootstrap"

  validation {
    condition     = var.bootstrap_app_image_tag != "latest" && !can(regex("@sha256:", var.bootstrap_app_image_tag))
    error_message = "Image tag must be an explicit immutable version tag (never latest or @sha256 digest, D-177)."
  }
}

variable "service_account_emails" {
  description = "Dedicated least-privilege runtime service account emails per role."
  type = object({
    api         = string
    monitor     = string
    sweeper     = string
    relay       = string
    migrate     = string
    smokescreen = string
  })
}

variable "secret_ids" {
  description = "Map of logical secret keys to Secret Manager secret IDs."
  type        = map(string)
}

variable "kms_key_version_names" {
  description = "Full Cloud KMS CryptoKeyVersion resource paths (.../cryptoKeyVersions/N) for sweeper and relay."
  type = object({
    evm    = string
    sui    = string
    solana = string
  })
}

variable "kms_webhook_key_names" {
  description = "Optional ordered list of Cloud KMS CryptoKeyVersion paths for zero-downtime webhook key rotation (defaults to [kms_key_version_names.evm])."
  type        = list(string)
  default     = []
}

variable "network_env" {
  description = "Network environment guard passed as NETWORK_ENV ('testnet' refuses mainnet CAIP-2 at boot; 'all' allows both testnet and mainnet)."
  type        = string

  validation {
    condition     = contains(["testnet", "mainnet", "all"], var.network_env)
    error_message = "network_env must be one of \"testnet\", \"mainnet\", or \"all\"."
  }
}

variable "valkey_server_ca_pem" {
  description = "PEM CA certificate bundle for Memorystore for Valkey TLS server verification (SERVER_AUTHENTICATION)."
  type        = string
  default     = ""
}

variable "enabled_networks" {
  description = "Comma-separated CAIP-2 network IDs enabled in this environment (testnets only in staging; 5 EVM + Solana + Sui in prod, D-178)."
  type        = string
}

variable "issuance_closed_networks" {
  description = "Comma-separated CAIP-2 network IDs closed to new payment registration while detection/sweeping continues."
  type        = string
  default     = ""
}

variable "pay_origin" {
  description = "Public origin URL of the hosted checkout app (e.g. https://pay.zkpay.cc)."
  type        = string
}

variable "jwt_issuer" {
  description = "Public API origin URL used as JWT_ISSUER (e.g. https://api.staging.zkpay.cc)."
  type        = string
}

variable "cors_allowed_origins" {
  description = "Comma-separated CORS allowlist for api (dashboard + checkout origins)."
  type        = string
}

variable "realtime_publish_base_url" {
  description = "Base URL of the Cloudflare Workers DO realtime hub for relay pushes (e.g. https://rt.zkpay.cc)."
  type        = string
}

variable "trust_proxy_hops" {
  description = "Number of trusted edge proxy hops (Cloudflare + GCP ALB) for Express/Nest trust proxy."
  type        = number
  default     = 2
}

variable "api_min_instances" {
  description = "Minimum warm instances for the stateless Cloud Run `api` service."
  type        = number
  default     = 1
}

variable "api_max_instances" {
  description = "Maximum autoscaled instances for the stateless Cloud Run `api` service."
  type        = number
  default     = 10
}

variable "worker_instance_counts" {
  description = "Manual instance counts for the three Cloud Run worker pools (monitor, sweeper, relay)."
  type = object({
    monitor = number
    sweeper = number
    relay   = number
  })
  default = {
    monitor = 1
    sweeper = 1
    relay   = 1
  }
}

variable "labels" {
  description = "Common labels applied to compute resources."
  type        = map(string)
  default     = {}
}
