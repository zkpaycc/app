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

run "free_plan_limits_the_sign_in_nonce" {
  command = plan
  module {
    source = "../modules/cloudflare-edge"
  }
  variables {
    cloudflare_plan = "free"
  }

  assert {
    condition     = length(cloudflare_ruleset.edge_rate_limits[0].rules) == 1
    error_message = "The Free plan allows one rate-limiting rule."
  }
  assert {
    condition     = cloudflare_ruleset.edge_rate_limits[0].rules[0].expression == "(http.host eq \"api.example.test\" and ((http.request.method eq \"POST\" and http.request.uri.path in {\"/v2/payments\" \"/v2/orders\"}) or (http.request.method in {\"GET\" \"HEAD\"} and http.request.uri.path eq \"/v2/auth/nonce\")))"
    error_message = "The rule must cover payment and order creation and the nonce route, on the api host only."
  }
}

run "paid_plans_limit_the_sign_in_nonce" {
  command = plan
  module {
    source = "../modules/cloudflare-edge"
  }
  variables {
    cloudflare_plan                  = "business"
    rate_limit_auth_nonce_per_minute = 7
  }

  assert {
    condition = one([
      for rule in cloudflare_ruleset.edge_rate_limits[0].rules : rule.ratelimit.requests_per_period
      if rule.expression == "(http.host eq \"api.example.test\" and http.request.method in {\"GET\" \"HEAD\"} and http.request.uri.path eq \"/v2/auth/nonce\")"
    ]) == 7
    error_message = "The nonce route needs its own rule at the configured rate."
  }
}
