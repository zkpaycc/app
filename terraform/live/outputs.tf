output "api_origin_ip" {
  description = "GCP External ALB static IPv4 address."
  value       = module.gcp_network.api_origin_ip
}

output "api_fqdn" {
  description = "Public API hostname (api.zkpay.cc)."
  value       = module.cloudflare_edge.api_fqdn
}

output "realtime_fqdn" {
  description = "Public Cloudflare Workers DO WebSocket hostname (rt.zkpay.cc)."
  value       = module.cloudflare_edge.realtime_fqdn
}

output "pages_domains" {
  description = "Cloudflare Pages custom hostnames (pay.zkpay.cc, app.zkpay.cc)."
  value       = module.cloudflare_edge.pages_domains
}

output "artifact_registry_repository" {
  description = "Artifact Registry Docker repository path."
  value       = module.gcp_compute.artifact_registry_repository
}

output "evm_operator_key_id" {
  description = "Cloud KMS secp256k1 HSM key ID for EVM sweeps & EIP-712 webhooks."
  value       = module.gcp_kms.evm_operator_key_id
}

output "sui_operator_key_id" {
  description = "Cloud KMS secp256k1 HSM key ID for Sui sweeps."
  value       = module.gcp_kms.sui_operator_key_id
}

output "solana_operator_key_id" {
  description = "Cloud KMS Ed25519 software key ID for Solana sweeps."
  value       = module.gcp_kms.solana_operator_key_id
}

output "postgres_connection_name" {
  description = "Cloud SQL PostgreSQL 18 connection name."
  value       = module.gcp_data.postgres_connection_name
}

output "evm_operator_key_version_name" {
  description = "Cloud KMS CryptoKeyVersion path for EVM sweeps & webhooks."
  value       = module.gcp_kms.evm_operator_key_version_name
}

output "sui_operator_key_version_name" {
  description = "Cloud KMS CryptoKeyVersion path for Sui sweeps."
  value       = module.gcp_kms.sui_operator_key_version_name
}

output "solana_operator_key_version_name" {
  description = "Cloud KMS CryptoKeyVersion path for Solana sweeps."
  value       = module.gcp_kms.solana_operator_key_version_name
}

output "check_readiness_job_name" {
  description = "Cloud Run job verifying worker heartbeats after rollout."
  value       = module.gcp_compute.check_readiness_job_name
}

output "smokescreen_proxy_url" {
  description = "Internal Smokescreen webhook egress proxy URL."
  value       = module.gcp_compute.smokescreen_proxy_url
}

output "cloudbuild_service_account_email" {
  description = "Dedicated least-privilege Cloud Build deploy service account email (when enabled)."
  value       = length(module.gcp_cloudbuild) > 0 ? module.gcp_cloudbuild[0].service_account_email : null
}

output "cloudbuild_trigger_id" {
  description = "Cloud Build live deploy trigger ID (when enabled)."
  value       = length(module.gcp_cloudbuild) > 0 ? module.gcp_cloudbuild[0].trigger_id : null
}

output "cloudbuild_approval_integration_name" {
  description = "GCP Application Integration workflow sending deploy approval emails from noreply-application-integration@google.com."
  value       = length(module.gcp_cloudbuild) > 0 ? module.gcp_cloudbuild[0].approval_integration_name : null
}
