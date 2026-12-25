locals {
  name_prefix = var.environment == "live" ? "zkpay" : "zkpay-${var.environment}"

  # A Cloud Armor rule takes at most 10 ranges.
  cloudflare_cidr_chunks = chunklist(concat(var.cloudflare_ipv4_cidrs, var.cloudflare_ipv6_cidrs), 10)
}

resource "google_compute_security_policy" "api_edge" {
  project     = var.project_id
  name        = "${local.name_prefix}-api-armor"
  description = "Lets in the addresses of Cloudflare and nobody else"

  dynamic "rule" {
    for_each = { for idx, cidrs in local.cloudflare_cidr_chunks : idx => cidrs }
    content {
      action      = "allow"
      priority    = 1000 + rule.key
      description = "Allow Cloudflare edge CIDR chunk ${rule.key}"
      match {
        versioned_expr = "SRC_IPS_V1"
        config {
          src_ip_ranges = rule.value
        }
      }
    }
  }

  rule {
    action      = "deny(403)"
    priority    = 2147483647
    description = "Default deny non-Cloudflare direct traffic"
    match {
      versioned_expr = "SRC_IPS_V1"
      config {
        src_ip_ranges = ["*"]
      }
    }
  }
}

resource "google_compute_region_network_endpoint_group" "api_neg" {
  project               = var.project_id
  name                  = "${local.name_prefix}-api-neg"
  region                = var.region
  network_endpoint_type = "SERVERLESS"

  cloud_run {
    service = var.api_service_name
  }
}

resource "google_compute_backend_service" "api" {
  project               = var.project_id
  name                  = "${local.name_prefix}-api-backend"
  protocol              = "HTTP"
  load_balancing_scheme = "EXTERNAL_MANAGED"
  security_policy       = google_compute_security_policy.api_edge.id

  backend {
    group = google_compute_region_network_endpoint_group.api_neg.id
  }

  log_config {
    enable      = true
    sample_rate = 1.0
  }
}

resource "google_compute_ssl_policy" "modern" {
  project         = var.project_id
  name            = "${local.name_prefix}-tls-modern"
  profile         = "MODERN"
  min_tls_version = "TLS_1_2"
}

resource "google_certificate_manager_dns_authorization" "api" {
  project = var.project_id
  name    = "${local.name_prefix}-api-dns-auth"
  domain  = var.api_hostname
  labels  = var.labels
}

resource "google_certificate_manager_certificate" "api" {
  project = var.project_id
  name    = "${local.name_prefix}-api-cert"
  labels  = var.labels

  managed {
    domains            = [var.api_hostname]
    dns_authorizations = [google_certificate_manager_dns_authorization.api.id]
  }
}

resource "google_certificate_manager_certificate_map" "api" {
  project = var.project_id
  name    = "${local.name_prefix}-api-cert-map"
  labels  = var.labels
}

resource "google_certificate_manager_certificate_map_entry" "api" {
  project      = var.project_id
  name         = "${local.name_prefix}-api-cert-entry"
  map          = google_certificate_manager_certificate_map.api.name
  hostname     = var.api_hostname
  certificates = [google_certificate_manager_certificate.api.id]
  labels       = var.labels
}

resource "google_certificate_manager_trust_config" "cloudflare_aop" {
  project     = var.project_id
  name        = "${local.name_prefix}-cf-aop-trust"
  location    = "global"
  description = "The CA that signs the certificate Cloudflare shows us"
  labels      = var.labels

  trust_stores {
    trust_anchors {
      pem_certificate = var.aop_ca_cert_pem
    }
  }
}

resource "google_network_security_server_tls_policy" "cloudflare_aop" {
  project     = var.project_id
  name        = "${local.name_prefix}-cf-aop-mtls"
  location    = "global"
  description = "Refuses connections without the certificate of our Cloudflare zone"
  allow_open  = false
  labels      = var.labels

  mtls_policy {
    client_validation_mode         = "REJECT_INVALID"
    client_validation_trust_config = "projects/${var.project_id}/locations/global/trustConfigs/${google_certificate_manager_trust_config.cloudflare_aop.name}"
  }
}

resource "google_compute_url_map" "api_https" {
  project         = var.project_id
  name            = "${local.name_prefix}-api-https-map"
  default_service = google_compute_backend_service.api.id
}

resource "google_compute_target_https_proxy" "api" {
  project           = var.project_id
  name              = "${local.name_prefix}-api-https-proxy"
  url_map           = google_compute_url_map.api_https.id
  certificate_map   = "//certificatemanager.googleapis.com/${google_certificate_manager_certificate_map.api.id}"
  ssl_policy        = google_compute_ssl_policy.modern.id
  server_tls_policy = google_network_security_server_tls_policy.cloudflare_aop.id
}

resource "google_compute_global_forwarding_rule" "api_https" {
  project               = var.project_id
  name                  = "${local.name_prefix}-api-https-fr"
  ip_protocol           = "TCP"
  load_balancing_scheme = "EXTERNAL_MANAGED"
  port_range            = "443"
  target                = google_compute_target_https_proxy.api.id
  ip_address            = var.api_origin_address_self_link
}

resource "google_compute_url_map" "http_redirect" {
  project = var.project_id
  name    = "${local.name_prefix}-http-redirect"

  default_url_redirect {
    https_redirect         = true
    redirect_response_code = "MOVED_PERMANENTLY_DEFAULT"
    strip_query            = false
  }
}

resource "google_compute_target_http_proxy" "http_redirect" {
  project = var.project_id
  name    = "${local.name_prefix}-http-redirect-proxy"
  url_map = google_compute_url_map.http_redirect.id
}

resource "google_compute_global_forwarding_rule" "http_redirect" {
  project               = var.project_id
  name                  = "${local.name_prefix}-http-redirect-fr"
  ip_protocol           = "TCP"
  load_balancing_scheme = "EXTERNAL_MANAGED"
  port_range            = "80"
  target                = google_compute_target_http_proxy.http_redirect.id
  ip_address            = var.api_origin_address_self_link
}

resource "google_logging_project_bucket_config" "alb_logs" {
  project        = var.project_id
  location       = "global"
  bucket_id      = "${local.name_prefix}-alb-logs"
  retention_days = var.log_retention_days
  description    = "Access logs of the load balancer"
}

resource "google_logging_project_sink" "alb_logs" {
  project                = var.project_id
  name                   = "${local.name_prefix}-alb-logs-sink"
  destination            = "logging.googleapis.com/${google_logging_project_bucket_config.alb_logs.id}"
  filter                 = "resource.type=\"http_load_balancer\" AND resource.labels.backend_service_name=\"${google_compute_backend_service.api.name}\""
  unique_writer_identity = true
}
