output "state_bucket_name" {
  description = "GCS bucket storing Terraform state for the unified live stack."
  value       = google_storage_bucket.tfstate.name
}

output "deploy_wif_provider_name" {
  description = "Full Workload Identity Provider resource name for main-branch Artifact Registry image builds."
  value       = google_iam_workload_identity_pool_provider.github_deploy.name
}

output "cd_deploy_service_account_email" {
  description = "Artifact-Registry-only CI image builder service account email."
  value       = google_service_account.cd_deploy.email
}
