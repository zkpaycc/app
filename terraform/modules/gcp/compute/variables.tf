variable "project_id" {
  description = "Google Cloud project ID for this environment."
  type        = string
}

variable "region" {
  description = "Google Cloud region for Cloud Run services, worker pools, and jobs."
  type        = string
}

variable "environment" {
  description = "Deployment environment label (live)."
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

variable "worker_network_tag" {
  description = "Network tag that puts the `worker` pool behind the private-destination egress firewall."
  type        = string
}

variable "deletion_protection" {
  description = "Enable Cloud Run service, worker pool, and job deletion protection."
  type        = bool
  default     = false
}

variable "bootstrap_app_image_tag" {
  description = "Image tag used only when Terraform creates or replaces a workload; CD owns the tag afterwards. Must support every role this module runs."
  type        = string

  validation {
    condition     = var.bootstrap_app_image_tag != "latest" && !can(regex("@sha256:", var.bootstrap_app_image_tag))
    error_message = "Image tag must be an explicit immutable version tag (never latest or @sha256 digest, D-177)."
  }
}

variable "service_account_emails" {
  description = "Dedicated least-privilege runtime service account emails per role."
  type = object({
    api     = string
    monitor = string
    worker  = string
    migrate = string
  })
}

variable "secret_ids" {
  description = "Map of logical secret keys to Secret Manager secret IDs."
  type        = map(string)
}

variable "provider_auth_secret_ids" {
  description = "Map of provider auth variables (SOLANA_GRPC_AUTH) to Secret Manager secret IDs, mounted in every workload that calls RPC providers."
  type        = map(string)
}

variable "rpc_config_json" {
  description = "RPC providers per network, without keys (RPC_CONFIG_JSON)."
  type        = string

  validation {
    condition = alltrue([
      for network in split(",", var.enabled_networks) :
      length(try(jsondecode(var.rpc_config_json).networks[trimspace(network)], [])) > 0
    ])
    error_message = "Every enabled network needs at least one provider in rpc_config_json."
  }
}

variable "sweeper_daily_gas_caps" {
  description = "The most that the operator wallet may spend on gas per network and UTC day, in the smallest unit (SWEEPER_DAILY_GAS_FEE_CAPS_JSON)."
  type        = map(string)

  validation {
    condition = alltrue([
      for network in split(",", var.enabled_networks) :
      can(regex("^[1-9][0-9]*$", var.sweeper_daily_gas_caps[trimspace(network)]))
    ])
    error_message = "Every enabled network needs a daily gas cap, as a whole number of the smallest unit."
  }
}

variable "kms_key_version_names" {
  description = "Full Cloud KMS CryptoKeyVersion resource paths (.../cryptoKeyVersions/N) for the `worker` pool."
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
  description = "Comma-separated CAIP-2 network IDs enabled in this environment (3 EVM chains + Solana + Sui, D-178)."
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
  description = "Public API origin URL used as JWT_ISSUER (e.g. https://api.zkpay.cc)."
  type        = string
}

variable "cors_allowed_origins" {
  description = "Comma-separated CORS allowlist for api (dashboard + checkout origins)."
  type        = string
}

variable "realtime_publish_base_url" {
  description = "Base URL of the Cloudflare Workers DO realtime hub for payment status pushes (e.g. https://rt.zkpay.cc)."
  type        = string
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

variable "labels" {
  description = "Common labels applied to compute resources."
  type        = map(string)
  default     = {}
}
