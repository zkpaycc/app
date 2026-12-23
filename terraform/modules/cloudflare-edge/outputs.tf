output "cloudflare_ipv4_cidrs" {
  description = "Live Cloudflare IPv4 CIDR list exported to origin firewall / Cloud Armor."
  value       = data.cloudflare_ip_ranges.this.ipv4_cidrs
}

output "cloudflare_ipv6_cidrs" {
  description = "Live Cloudflare IPv6 CIDR list exported to origin firewall / Cloud Armor."
  value       = data.cloudflare_ip_ranges.this.ipv6_cidrs
}

output "api_fqdn" {
  description = "Proxied API hostname."
  value       = cloudflare_dns_record.api.name
}

output "realtime_fqdn" {
  description = "Cloudflare Workers Durable Object WebSocket hub hostname."
  value       = cloudflare_workers_custom_domain.realtime.hostname
}

output "pages_domains" {
  description = "Map of Pages application keys to their bound custom hostnames."
  value       = { for k, v in cloudflare_pages_domain.apps : k => v.name }
}

output "aop_ca_cert_pem" {
  description = "CA certificate the origin must trust. Known only once Cloudflare presents the matching client certificate."
  value       = tls_self_signed_cert.aop_ca.cert_pem
  depends_on  = [cloudflare_authenticated_origin_pulls.api]
}
