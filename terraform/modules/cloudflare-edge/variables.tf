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

variable "docs_hostname" {
  description = "FQDN for the developer docs (e.g. docs.zkpay.cc)."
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
  description = "Whether the root domain points to the homepage project. The project itself always exists."
  type        = bool
  default     = false
}

variable "support_inbox" {
  description = "Inbox that gets the mail to support@<root_domain>. Cloudflare mails it a confirmation link when it is set or changed."
  type        = string
  default     = null
}

variable "manage_support_mail" {
  description = "Whether Cloudflare handles the root domain's mail. Delete the MX and SPF records of the old mail provider first."
  type        = bool
  default     = false

  validation {
    condition     = !var.manage_support_mail || var.support_inbox != null
    error_message = "Set support_inbox before Cloudflare takes over the mail."
  }
}

variable "dmarc_report_address" {
  description = "Address that gets the reports of other mail servers about mail from the root domain, without mailto:."
  type        = string
  default     = null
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

variable "rate_limit_per_10s" {
  description = "Coarse per-IP edge flood ceiling per 10 s and Cloudflare location across rate-limited api routes; tighter per-IP limits for anonymous payment creation and auth nonces run in api."
  type        = number
  default     = 100
}
