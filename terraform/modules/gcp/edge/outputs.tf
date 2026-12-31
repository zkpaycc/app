output "certificate_dns_auth_record" {
  description = "DNS CNAME authorization record required by Google Certificate Manager to issue the API managed certificate."
  value       = google_certificate_manager_dns_authorization.api.dns_resource_record
}
