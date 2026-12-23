variable "environment" {
  description = "Deployment environment label used in resource names and comments (e.g. live)."
  type        = string
}

variable "cloudflare_account_id" {
  description = "Cloudflare account ID owning Pages projects and the realtime Worker."
  type        = string
}

variable "cloudflare_zone_id" {
  description = "Cloudflare DNS zone ID for zkpay.cc."
  type        = string
}

variable "root_domain" {
  description = "Base domain (e.g. zkpay.cc)."
  type        = string
}

variable "api_hostname" {
  description = "FQDN for the backend API (e.g. api.zkpay.cc)."
  type        = string
}

variable "pay_hostname" {
  description = "FQDN for the hosted checkout & explorer app (e.g. pay.zkpay.cc)."
  type        = string
}

variable "dashboard_hostname" {
  description = "FQDN for the merchant dashboard (e.g. app.zkpay.cc)."
  type        = string
}

variable "realtime_hostname" {
  description = "FQDN for the Cloudflare Workers Durable Objects WebSocket hub (e.g. rt.zkpay.cc)."
  type        = string
}

variable "pos_hostname" {
  description = "Optional FQDN for the POS PWA (e.g. pos.zkpay.cc). Set null if not yet provisioned."
  type        = string
  default     = null
}

variable "manage_apex_homepage" {
  description = "Whether to manage the apex domain homepage Pages project."
  type        = bool
  default     = false
}

variable "manage_zone_settings" {
  description = "Whether to manage the zone-level TLS settings."
  type        = bool
  default     = true
}

variable "manage_edge_rate_limits" {
  description = "Whether to create the zone-level http_ratelimit ruleset (defaults to manage_zone_settings)."
  type        = bool
  default     = null
}

variable "api_origin_ip" {
  description = "Cloud-agnostic origin IPv4 address for the API load balancer (GCP ALB today; swap to AWS/Hetzner/Fly in one variable)."
  type        = string
}

variable "realtime_worker_service" {
  description = "Cloudflare Worker script name deployed by Wrangler (`web/apps/realtime/wrangler.toml`)."
  type        = string
  default     = "zkpay-realtime"
}

variable "pages_project_prefix" {
  description = "Prefix for Cloudflare Pages projects (e.g. zkpay)."
  type        = string
}

variable "aop_client_cert_pem" {
  description = "PEM-encoded client certificate uploaded to Cloudflare Authenticated Origin Pulls for mutual TLS to the API origin. Leave null until rotated/provisioned."
  type        = string
  default     = null
}

variable "aop_client_key_pem" {
  description = "PEM-encoded private key paired with aop_client_cert_pem."
  type        = string
  sensitive   = true
  default     = null
}

variable "cloudflare_plan" {
  description = "Cloudflare zone plan tier governing http_ratelimit ruleset limits (free: 1 rule / 10 s window; pro+: 3 per-route 60 s rules)."
  type        = string
  default     = "free"

  validation {
    condition     = contains(["free", "pro", "business", "enterprise"], var.cloudflare_plan)
    error_message = "cloudflare_plan must be one of free, pro, business, or enterprise."
  }
}

variable "rate_limit_free_plan_per_10s" {
  description = "Combined edge IP rate limit per 10 s on POST /v2/payments, POST /v2/orders and GET /v2/auth/nonce when cloudflare_plan == \"free\"."
  type        = number
  default     = 10
}

variable "rate_limit_payments_per_minute" {
  description = "Edge IP rate limit per minute on POST /v2/payments (protects noeviction Redis, D-167)."
  type        = number
  default     = 30
}

variable "rate_limit_orders_per_minute" {
  description = "Edge IP rate limit per minute on POST /v2/orders (D-167)."
  type        = number
  default     = 15
}

variable "rate_limit_auth_nonce_per_minute" {
  description = "Edge IP rate limit per minute on GET /v2/auth/nonce (D-167)."
  type        = number
  default     = 20
}
