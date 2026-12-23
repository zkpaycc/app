output "api_origin_ip" {
  description = "Global static IPv4 address for the API load balancer (wired into modules/cloudflare-edge)."
  value       = google_compute_global_address.api_origin.address
}

output "api_origin_address_self_link" {
  description = "Self link of the global static IPv4 address for the ALB forwarding rules."
  value       = google_compute_global_address.api_origin.self_link
}

output "vpc_id" {
  description = "VPC network resource ID."
  value       = google_compute_network.vpc.id
}

output "vpc_name" {
  description = "VPC network name."
  value       = google_compute_network.vpc.name
}

output "cloudrun_subnet_id" {
  description = "Direct VPC egress subnet ID for Cloud Run services and worker pools."
  value       = google_compute_subnetwork.cloudrun.id
}

output "cloudrun_subnet_name" {
  description = "Direct VPC egress subnet name."
  value       = google_compute_subnetwork.cloudrun.name
}

output "worker_network_tag" {
  description = "Network tag that limits a workload's VPC egress to Postgres and Valkey."
  value       = local.worker_network_tag

  depends_on = [
    google_compute_firewall.allow_worker_postgres,
    google_compute_firewall.allow_worker_valkey,
    google_compute_firewall.deny_worker_egress,
  ]
}

output "psa_connection_id" {
  description = "Private Services Access peering dependency anchor."
  value       = google_service_networking_connection.psa.id
}

output "memorystore_psc_policy_id" {
  description = "PSC service connection policy ID for Memorystore for Valkey."
  value       = google_network_connectivity_service_connection_policy.memorystore.id
}
