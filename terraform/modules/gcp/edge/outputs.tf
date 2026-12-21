output "certificate_dns_auth_record" {
  description = "DNS CNAME authorization record required by Google Certificate Manager to issue the API managed certificate."
  value       = google_certificate_manager_dns_authorization.api.dns_resource_record
}

output "security_policy_id" {
  description = "Cloud Armor security policy ID protecting the API load balancer."
  value       = google_compute_security_policy.api_edge.id
}

output "https_forwarding_rule_id" {
  description = "Global External ALB HTTPS forwarding rule ID."
  value       = google_compute_global_forwarding_rule.api_https.id
}
