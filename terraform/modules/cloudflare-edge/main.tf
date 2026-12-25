# =============================================================================
# Cloud-Agnostic Cloudflare Edge Module (D-178)
#
# Zero GCP/AWS/Hetzner dependencies live in this module. Switching the backend
# compute provider requires ONLY changing `var.api_origin_ip` (and the mTLS CA
# bundle on the new origin).
#
# Ownership boundary:
# - Terraform owns: DNS records, zone TLS settings, WAF/edge IP rate-limiting
#   rulesets, Authenticated Origin Pulls (mTLS), Pages project shells & custom
#   domains, and the `rt.<domain>` Worker custom domain.
# - Wrangler CD (`web/.github/workflows/*`) owns: Pages build artifacts,
#   `apps/realtime` Worker bundle, and Durable Object SQLite `[[migrations]]`.
# =============================================================================

# Export Cloudflare edge IP ranges so the origin firewall / Cloud Armor allows
# ONLY Cloudflare edge traffic without hardcoded CIDR drift.
data "cloudflare_ip_ranges" "this" {}

locals {
  pages_projects = merge(
    {
      pay = {
        name     = "${var.pages_project_prefix}-pay"
        hostname = var.pay_hostname
      }
      dashboard = {
        name     = "${var.pages_project_prefix}-dashboard"
        hostname = var.dashboard_hostname
      }
      docs = {
        name     = "${var.pages_project_prefix}-docs"
        hostname = var.docs_hostname
      }
      homepage = {
        name     = "${var.pages_project_prefix}-homepage"
        hostname = var.root_domain
      }
    },
    var.pos_hostname != null ? {
      pos = {
        name     = "${var.pages_project_prefix}-pos"
        hostname = var.pos_hostname
      }
    } : {},
  )
  pages_on_their_domain = { for app, project in local.pages_projects : app => project if app != "homepage" || var.manage_apex_homepage }

  www_hostname  = "www.${var.root_domain}"
  support_email = "support@${var.root_domain}"

  zone_tls_settings = var.manage_zone_settings ? {
    ssl                      = "strict"
    min_tls_version          = "1.2"
    always_use_https         = "on"
    automatic_https_rewrites = "on"
    tls_1_3                  = "on"
  } : {}

  aop_validity_hours     = 87600
  manage_rate_limits     = coalesce(var.manage_edge_rate_limits, var.manage_zone_settings)
  rate_limit_hostnames   = [var.api_hostname]
  rate_limit_host_clause = length(local.rate_limit_hostnames) == 1 ? "http.host eq \"${local.rate_limit_hostnames[0]}\"" : "http.host in {${join(" ", [for h in local.rate_limit_hostnames : "\"${h}\""])}}"
  rate_limited_posts     = "http.request.method eq \"POST\" and http.request.uri.path eq \"/v2/payments\""
  rate_limited_nonce     = "http.request.method in {\"GET\" \"HEAD\"} and http.request.uri.path eq \"/v2/auth/nonce\""
}

# ---------------------------------------------------------------------------
# DNS Records (proxied orange-cloud for API + Pages custom domains)
# ---------------------------------------------------------------------------

resource "cloudflare_dns_record" "api" {
  zone_id = var.cloudflare_zone_id
  name    = var.api_hostname
  type    = "A"
  content = var.api_origin_ip
  ttl     = 1 # Automatic when proxied
  proxied = true
  comment = "zkpay ${var.environment} API origin (${var.api_origin_ip})"
}

resource "cloudflare_dns_record" "pages" {
  for_each = local.pages_on_their_domain

  zone_id = var.cloudflare_zone_id
  name    = each.value.hostname
  type    = "CNAME"
  content = "${each.value.name}.pages.dev"
  ttl     = 1
  proxied = true
  comment = "zkpay ${var.environment} Cloudflare Pages (${each.key})"
}

# Cloudflare answers for www with the redirect below, so nothing is ever sent to this address.
resource "cloudflare_dns_record" "www" {
  zone_id = var.cloudflare_zone_id
  name    = local.www_hostname
  type    = "AAAA"
  content = "100::"
  ttl     = 1
  proxied = true
  comment = "zkpay ${var.environment} redirect to ${var.root_domain}"
}

resource "cloudflare_ruleset" "redirects" {
  zone_id     = var.cloudflare_zone_id
  name        = "zkpay redirects (${var.environment})"
  description = "Sends www to ${var.root_domain}."
  kind        = "zone"
  phase       = "http_request_dynamic_redirect"

  rules = [
    {
      action      = "redirect"
      description = "www to ${var.root_domain}"
      enabled     = true
      expression  = "http.host eq \"${local.www_hostname}\""
      action_parameters = {
        from_value = {
          status_code           = 301
          preserve_query_string = true
          target_url = {
            expression = "concat(\"https://${var.root_domain}\", http.request.uri.path)"
          }
        }
      }
    }
  ]
}

# ---------------------------------------------------------------------------
# Zone-level TLS Security Baseline
# ---------------------------------------------------------------------------

resource "cloudflare_zone_setting" "tls" {
  for_each = local.zone_tls_settings

  zone_id    = var.cloudflare_zone_id
  setting_id = each.key
  value      = each.value
}

# ---------------------------------------------------------------------------
# Per-Hostname Authenticated Origin Pulls (mTLS to origin ALB)
#
# Cloudflare requires a leaf certificate signed by a CA, and the load balancer trusts that CA.
# Both last 10 years.
# ---------------------------------------------------------------------------

resource "tls_private_key" "aop_ca" {
  algorithm   = "ECDSA"
  ecdsa_curve = "P256"
}

resource "tls_self_signed_cert" "aop_ca" {
  private_key_pem       = tls_private_key.aop_ca.private_key_pem
  is_ca_certificate     = true
  validity_period_hours = local.aop_validity_hours
  allowed_uses          = ["cert_signing"]

  subject {
    common_name = "zkpay ${var.environment} origin pull CA"
  }
}

resource "tls_private_key" "aop_client" {
  algorithm   = "ECDSA"
  ecdsa_curve = "P256"
}

resource "tls_cert_request" "aop_client" {
  private_key_pem = tls_private_key.aop_client.private_key_pem

  subject {
    common_name = "cloudflare.${var.api_hostname}"
  }
}

resource "tls_locally_signed_cert" "aop_client" {
  cert_request_pem      = tls_cert_request.aop_client.cert_request_pem
  ca_private_key_pem    = tls_private_key.aop_ca.private_key_pem
  ca_cert_pem           = tls_self_signed_cert.aop_ca.cert_pem
  validity_period_hours = local.aop_validity_hours
  allowed_uses          = ["digital_signature", "client_auth"]
}

resource "cloudflare_authenticated_origin_pulls_hostname_certificate" "api" {
  zone_id     = var.cloudflare_zone_id
  certificate = tls_locally_signed_cert.aop_client.cert_pem
  private_key = tls_private_key.aop_client.private_key_pem
}

resource "cloudflare_authenticated_origin_pulls" "api" {
  zone_id = var.cloudflare_zone_id
  config = [
    {
      cert_id  = cloudflare_authenticated_origin_pulls_hostname_certificate.api.id
      enabled  = true
      hostname = var.api_hostname
    }
  ]
}

# ---------------------------------------------------------------------------
# Edge IP Rate Limiting (protects noeviction Redis from unauth OOM, D-167)
#
# One rule with a 10 s window, because that is all the Free plan allows.
# ---------------------------------------------------------------------------

# The rule compares exact paths, so doubled slashes and backslashes have to be merged first.
resource "cloudflare_url_normalization_settings" "edge" {
  count = local.manage_rate_limits ? 1 : 0

  zone_id = var.cloudflare_zone_id
  type    = "cloudflare"
  scope   = "incoming"
}

resource "cloudflare_ruleset" "edge_rate_limits" {
  count = local.manage_rate_limits ? 1 : 0

  depends_on = [cloudflare_url_normalization_settings.edge]

  zone_id     = var.cloudflare_zone_id
  name        = "zkpay edge IP rate limits (${var.environment})"
  description = "Per-IP throttling on unauthenticated api routes before traffic reaches the origin (D-167)."
  kind        = "zone"
  phase       = "http_ratelimit"

  rules = [
    {
      action      = "block"
      description = "Rate-limit unauthenticated routes per IP"
      enabled     = true
      expression  = "(${local.rate_limit_host_clause} and ((${local.rate_limited_posts}) or (${local.rate_limited_nonce})))"
      ratelimit = {
        characteristics     = ["cf.colo.id", "ip.src"]
        period              = 10
        requests_per_period = var.rate_limit_per_10s
        mitigation_timeout  = 10
      }
    }
  ]
}

# ---------------------------------------------------------------------------
# Cloudflare Pages Projects & Custom Domains (Wrangler owns build artifacts)
# ---------------------------------------------------------------------------

resource "cloudflare_pages_project" "apps" {
  for_each = local.pages_projects

  account_id        = var.cloudflare_account_id
  name              = each.value.name
  production_branch = "main"

  lifecycle {
    # Wrangler `pages deploy` owns runtime deployment config and build artifacts.
    ignore_changes = [
      build_config,
      deployment_configs,
    ]
  }
}

resource "cloudflare_pages_domain" "apps" {
  for_each = local.pages_on_their_domain

  account_id   = var.cloudflare_account_id
  project_name = cloudflare_pages_project.apps[each.key].name
  name         = each.value.hostname
}

# ---------------------------------------------------------------------------
# Mail for support@<domain>: forwarded to an inbox, answered through Cloudflare's SMTP server
# ---------------------------------------------------------------------------

# Cloudflare forwards nothing until the owner of the inbox opens the link it mails them.
resource "cloudflare_email_routing_address" "support" {
  count = var.support_inbox == null ? 0 : 1

  account_id = var.cloudflare_account_id
  email      = var.support_inbox
}

resource "cloudflare_email_routing_dns" "support" {
  count = var.manage_support_mail ? 1 : 0

  zone_id = var.cloudflare_zone_id
  name    = var.root_domain
}

resource "cloudflare_email_routing_rule" "support" {
  count = var.manage_support_mail ? 1 : 0

  depends_on = [cloudflare_email_routing_dns.support, cloudflare_email_routing_address.support]

  zone_id = var.cloudflare_zone_id
  name    = local.support_email
  enabled = true
  matchers = [
    {
      type  = "literal"
      field = "to"
      value = local.support_email
    }
  ]
  actions = [
    {
      type  = "forward"
      value = [var.support_inbox]
    }
  ]
}

resource "cloudflare_email_sending_subdomain" "support" {
  count = var.manage_support_mail ? 1 : 0

  zone_id = var.cloudflare_zone_id
  name    = var.root_domain
}

# ---------------------------------------------------------------------------
# Cloudflare Workers Custom Domain for `apps/realtime` (PaymentChannelDO)
# Wrangler deploys the Worker script & DO SQLite `[[migrations]]` cleanly.
# ---------------------------------------------------------------------------

resource "cloudflare_workers_custom_domain" "realtime" {
  account_id = var.cloudflare_account_id
  zone_id    = var.cloudflare_zone_id
  hostname   = var.realtime_hostname
  service    = var.realtime_worker_service
}
