output "api_origin_ip" {
  description = "GCP External ALB static IPv4 address for production."
  value       = module.gcp_network.api_origin_ip
}

output "api_fqdn" {
  description = "Public production API hostname."
  value       = module.cloudflare_edge.api_fqdn
}

output "realtime_fqdn" {
  description = "Public production Cloudflare Workers DO WebSocket hostname."
  value       = module.cloudflare_edge.realtime_fqdn
}

output "pages_domains" {
  description = "Cloudflare Pages custom hostnames in production."
  value       = module.cloudflare_edge.pages_domains
}

output "artifact_registry_repository" {
  description = "Artifact Registry Docker repository path for production images."
  value       = module.gcp_compute.artifact_registry_repository
}

output "evm_operator_key_id" {
  description = "Cloud KMS secp256k1 HSM key ID for production EVM sweeps & webhooks."
  value       = module.gcp_kms.evm_operator_key_id
}

output "sui_operator_key_id" {
  description = "Cloud KMS secp256k1 HSM key ID for production Sui sweeps."
  value       = module.gcp_kms.sui_operator_key_id
}

output "solana_operator_key_id" {
  description = "Cloud KMS Ed25519 software key ID for production Solana sweeps."
  value       = module.gcp_kms.solana_operator_key_id
}

output "postgres_connection_name" {
  description = "Cloud SQL PostgreSQL 18 connection name for production."
  value       = module.gcp_data.postgres_connection_name
}

output "evm_operator_key_version_name" {
  description = "Cloud KMS CryptoKeyVersion path for production EVM sweeps & webhooks."
  value       = module.gcp_kms.evm_operator_key_version_name
}

output "sui_operator_key_version_name" {
  description = "Cloud KMS CryptoKeyVersion path for production Sui sweeps."
  value       = module.gcp_kms.sui_operator_key_version_name
}

output "solana_operator_key_version_name" {
  description = "Cloud KMS CryptoKeyVersion path for production Solana sweeps."
  value       = module.gcp_kms.solana_operator_key_version_name
}

output "check_readiness_job_name" {
  description = "Cloud Run job verifying production worker heartbeats after rollout."
  value       = module.gcp_compute.check_readiness_job_name
}

output "smokescreen_proxy_url" {
  description = "Internal Smokescreen webhook egress proxy URL."
  value       = module.gcp_compute.smokescreen_proxy_url
}
