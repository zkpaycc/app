mock_provider "google" {}
mock_provider "google-beta" {}

run "the_load_balancer_requires_the_cloudflare_certificate" {
  command = plan
  module {
    source = "../modules/gcp/edge"
  }
  variables {
    project_id                   = "test-project"
    region                       = "us-central1"
    environment                  = "live"
    api_hostname                 = "api.example.test"
    api_service_name             = "zkpay-api"
    api_origin_address_self_link = "projects/test-project/global/addresses/zkpay-api"
    cloudflare_ipv4_cidrs        = ["192.0.2.0/24"]
    cloudflare_ipv6_cidrs        = ["2001:db8::/32"]
    aop_ca_cert_pem              = "test-ca"
  }

  assert {
    condition     = google_network_security_server_tls_policy.cloudflare_aop.mtls_policy[0].client_validation_mode == "REJECT_INVALID" && !google_network_security_server_tls_policy.cloudflare_aop.allow_open
    error_message = "A connection without Cloudflare's certificate must be refused."
  }
  assert {
    condition     = google_certificate_manager_trust_config.cloudflare_aop.trust_stores[0].trust_anchors[0].pem_certificate == "test-ca"
    error_message = "The load balancer must trust the CA that signed Cloudflare's certificate."
  }
}
