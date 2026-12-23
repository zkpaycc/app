mock_provider "cloudflare" {}

variables {
  environment             = "live"
  cloudflare_account_id   = "test-account"
  cloudflare_zone_id      = "0123456789abcdef0123456789abcdef"
  root_domain             = "example.test"
  api_hostname            = "api.example.test"
  pay_hostname            = "pay.example.test"
  dashboard_hostname      = "app.example.test"
  realtime_hostname       = "rt.example.test"
  api_origin_ip           = "192.0.2.1"
  pages_project_prefix    = "test"
  manage_edge_rate_limits = true
}

run "one_rule_covers_every_unauthenticated_write" {
  command = plan
  module {
    source = "../modules/cloudflare-edge"
  }

  assert {
    condition     = length(cloudflare_ruleset.edge_rate_limits[0].rules) == 1
    error_message = "The Free plan allows one rate-limiting rule."
  }
  assert {
    condition     = cloudflare_ruleset.edge_rate_limits[0].rules[0].expression == "(http.host eq \"api.example.test\" and ((http.request.method eq \"POST\" and http.request.uri.path in {\"/v2/payments\" \"/v2/orders\" \"/v2/incidents/address-mismatch\"}) or (http.request.method in {\"GET\" \"HEAD\"} and http.request.uri.path eq \"/v2/auth/nonce\")))"
    error_message = "The rule must cover payments, orders, mismatch reports and the nonce route, on the api host only."
  }
  assert {
    condition     = cloudflare_url_normalization_settings.edge[0].type == "cloudflare" && cloudflare_url_normalization_settings.edge[0].scope == "incoming"
    error_message = "Doubled slashes and backslashes must be merged before the exact-path rule runs."
  }
}

run "cloudflare_always_presents_a_client_certificate" {
  command = plan
  module {
    source = "../modules/cloudflare-edge"
  }

  assert {
    condition     = cloudflare_authenticated_origin_pulls.api.config[0].enabled && cloudflare_authenticated_origin_pulls.api.config[0].hostname == "api.example.test"
    error_message = "Cloudflare must present its client certificate on the api host."
  }
  assert {
    condition     = contains(tls_locally_signed_cert.aop_client.allowed_uses, "client_auth") && !tls_locally_signed_cert.aop_client.is_ca_certificate
    error_message = "Google only accepts a non-CA leaf with the clientAuth usage."
  }
}
