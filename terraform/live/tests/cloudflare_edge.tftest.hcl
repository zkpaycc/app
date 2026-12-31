mock_provider "cloudflare" {}

variables {
  environment             = "live"
  cloudflare_account_id   = "test-account"
  cloudflare_zone_id      = "0123456789abcdef0123456789abcdef"
  root_domain             = "example.test"
  api_hostname            = "api.example.test"
  pay_hostname            = "pay.example.test"
  dashboard_hostname      = "app.example.test"
  docs_hostname           = "docs.example.test"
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
    condition     = cloudflare_ruleset.edge_rate_limits[0].rules[0].expression == "(http.host eq \"api.example.test\" and ((http.request.method eq \"POST\" and http.request.uri.path eq \"/v2/payments\") or (http.request.method in {\"GET\" \"HEAD\"} and http.request.uri.path eq \"/v2/auth/nonce\")))"
    error_message = "The rule must cover payments and the nonce route, on the api host only."
  }
  assert {
    condition     = cloudflare_url_normalization_settings.edge[0].type == "cloudflare" && cloudflare_url_normalization_settings.edge[0].scope == "incoming"
    error_message = "Doubled slashes and backslashes must be merged before the exact-path rule runs."
  }
  assert {
    condition     = cloudflare_ruleset.edge_rate_limits[0].rules[0].ratelimit.requests_per_period == 100
    error_message = "The edge flood ceiling must default to 100 requests per 10 seconds so single-IP merchants can reach their 600/min limit."
  }
  assert {
    condition     = cloudflare_ruleset.edge_rate_limits[0].rules[0].ratelimit.period == 10
    error_message = "The Free zone plan requires a 10-second counting period."
  }
  assert {
    condition     = cloudflare_ruleset.edge_rate_limits[0].rules[0].ratelimit.mitigation_timeout == 10
    error_message = "The Free zone plan requires a 10-second mitigation timeout."
  }
}

run "each_pages_app_has_a_proxied_record_and_a_custom_domain" {
  command = plan
  module {
    source = "../modules/cloudflare-edge"
  }

  assert {
    condition = { for app, domain in cloudflare_pages_domain.apps : app => domain.name } == {
      pay       = "pay.example.test"
      dashboard = "app.example.test"
      docs      = "docs.example.test"
    }
    error_message = "The pay app, the dashboard and the docs each need their own hostname."
  }
  assert {
    condition     = keys(cloudflare_dns_record.pages) == keys(cloudflare_pages_domain.apps)
    error_message = "A hostname only works with both a DNS record and a custom domain."
  }
  assert {
    condition     = cloudflare_dns_record.pages["docs"].content == "test-docs.pages.dev" && cloudflare_dns_record.pages["docs"].proxied
    error_message = "The docs hostname must be a proxied CNAME to its Pages project."
  }
  assert {
    condition     = cloudflare_pages_project.apps["homepage"].name == "test-homepage"
    error_message = "The homepage project has to exist before the root domain moves to it."
  }
}

run "the_root_domain_moves_to_the_homepage_when_asked" {
  command = plan
  module {
    source = "../modules/cloudflare-edge"
  }

  variables {
    manage_apex_homepage = true
  }

  assert {
    condition     = cloudflare_pages_domain.apps["homepage"].name == "example.test"
    error_message = "The homepage must be served on the root domain."
  }
  assert {
    condition     = cloudflare_dns_record.pages["homepage"].name == "example.test" && cloudflare_dns_record.pages["homepage"].content == "test-homepage.pages.dev"
    error_message = "The root domain must be a CNAME to the homepage project."
  }
}

run "www_redirects_to_the_root_domain" {
  command = plan
  module {
    source = "../modules/cloudflare-edge"
  }

  assert {
    condition     = cloudflare_dns_record.www.name == "www.example.test" && cloudflare_dns_record.www.proxied
    error_message = "Only a proxied record sends www through the redirect rule."
  }
  assert {
    condition     = cloudflare_ruleset.redirects.phase == "http_request_dynamic_redirect" && cloudflare_ruleset.redirects.rules[0].enabled
    error_message = "The rule only runs when it is on and in the redirect phase."
  }
  assert {
    condition     = cloudflare_ruleset.redirects.rules[0].expression == "http.host eq \"www.example.test\""
    error_message = "The rule must match www and no other host."
  }
  assert {
    condition     = cloudflare_ruleset.redirects.rules[0].action_parameters.from_value.status_code == 301
    error_message = "The redirect must be permanent."
  }
  assert {
    condition     = cloudflare_ruleset.redirects.rules[0].action_parameters.from_value.target_url.expression == "concat(\"https://example.test\", http.request.uri.path)" && cloudflare_ruleset.redirects.rules[0].action_parameters.from_value.preserve_query_string
    error_message = "The redirect must keep the path and the query."
  }
}

run "cloudflare_serves_our_pages_as_they_are" {
  command = plan
  module {
    source = "../modules/cloudflare-edge"
  }

  assert {
    condition     = cloudflare_ruleset.page_settings.phase == "http_config_settings" && cloudflare_ruleset.page_settings.rules[0].enabled && cloudflare_ruleset.page_settings.rules[0].expression == "true"
    error_message = "The rule must be on and cover every request."
  }
  assert {
    condition     = cloudflare_ruleset.page_settings.rules[0].action == "set_config" && cloudflare_ruleset.page_settings.rules[0].action_parameters.disable_rum
    error_message = "The rule must keep Cloudflare's analytics script out."
  }
  assert {
    condition     = cloudflare_ruleset.page_settings.rules[0].action_parameters.email_obfuscation == false
    error_message = "The rule must leave addresses, and commands like npx zkpay-recover@2.2.0, as they are."
  }
}

run "an_inbox_alone_leaves_the_mail_records_as_they_are" {
  command = plan
  module {
    source = "../modules/cloudflare-edge"
  }

  variables {
    support_inbox = "inbox@example.org"
  }

  assert {
    condition     = cloudflare_email_routing_address.support[0].email == "inbox@example.org"
    error_message = "Cloudflare has to ask the inbox for permission before mail can move."
  }
  assert {
    condition     = length(cloudflare_email_routing_dns.support) + length(cloudflare_email_routing_rule.support) + length(cloudflare_email_sending_subdomain.support) + length(cloudflare_dns_record.dmarc) == 0
    error_message = "The mail records must not change before the switch."
  }
}

run "support_mail_is_forwarded_and_can_be_answered" {
  command = plan
  module {
    source = "../modules/cloudflare-edge"
  }

  variables {
    support_inbox       = "inbox@example.org"
    manage_support_mail = true
  }

  assert {
    condition     = cloudflare_email_routing_dns.support[0].name == null
    error_message = "Without a name the root domain receives mail. Cloudflare refuses the root domain as a name."
  }
  assert {
    condition     = cloudflare_email_sending_subdomain.support[0].name == "example.test"
    error_message = "The root domain must be able to send."
  }
  assert {
    condition     = toset([for rule in cloudflare_email_routing_rule.support : one(rule.matchers).value]) == toset(["support@example.test", "security@example.test"])
    error_message = "Mail to support@ must arrive, and to security@, which published packages still name."
  }
  assert {
    condition     = alltrue([for rule in cloudflare_email_routing_rule.support : rule.enabled && one(rule.matchers).type == "literal" && one(rule.matchers).field == "to"])
    error_message = "Each rule must be on and match its address exactly."
  }
  assert {
    condition     = alltrue([for rule in cloudflare_email_routing_rule.support : one(rule.actions).type == "forward" && one(rule.actions).value == tolist(["inbox@example.org"])])
    error_message = "Every address must reach the inbox."
  }
}

run "other_mail_servers_refuse_fake_mail" {
  command = plan
  module {
    source = "../modules/cloudflare-edge"
  }

  variables {
    support_inbox       = "inbox@example.org"
    manage_support_mail = true
  }

  assert {
    condition     = cloudflare_dns_record.dmarc[0].name == "_dmarc.example.test" && cloudflare_dns_record.dmarc[0].type == "TXT"
    error_message = "Mail servers look for the policy in a TXT record at _dmarc."
  }
  assert {
    condition     = cloudflare_dns_record.dmarc[0].content == "\"v=DMARC1; p=reject\""
    error_message = "Mail that only claims to come from the domain must be refused."
  }
}

run "other_mail_servers_report_what_they_saw" {
  command = plan
  module {
    source = "../modules/cloudflare-edge"
  }

  variables {
    support_inbox        = "inbox@example.org"
    manage_support_mail  = true
    dmarc_report_address = "reports@example.net"
  }

  assert {
    condition     = cloudflare_dns_record.dmarc[0].content == "\"v=DMARC1; p=reject; rua=mailto:reports@example.net\""
    error_message = "The reports must go to the address that was set."
  }
}

run "mail_stays_where_it_is_until_the_inbox_agrees" {
  command = plan
  module {
    source = "../modules/cloudflare-edge"
  }

  override_resource {
    target          = cloudflare_email_routing_address.support
    override_during = plan
    values          = { verified = null }
  }

  variables {
    support_inbox       = "inbox@example.org"
    manage_support_mail = true
  }

  expect_failures = [cloudflare_email_routing_dns.support]
}

run "mail_cannot_move_without_an_inbox" {
  command = plan
  module {
    source = "../modules/cloudflare-edge"
  }

  variables {
    manage_support_mail = true
  }

  expect_failures = [var.manage_support_mail]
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
