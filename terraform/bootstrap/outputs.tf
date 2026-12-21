output "state_bucket_name" {
  description = "GCS bucket storing Terraform state for staging and production stacks."
  value       = google_storage_bucket.tfstate.name
}

output "staging_wif_provider_name" {
  description = "Full Workload Identity Provider resource name for GitHub Actions staging & PR plans."
  value       = google_iam_workload_identity_pool_provider.github_staging.name
}

output "production_wif_provider_name" {
  description = "Full Workload Identity Provider resource name for manual production Terraform apply & CD."
  value       = google_iam_workload_identity_pool_provider.github_production.name
}

output "tf_plan_service_account_email" {
  description = "Read-only Terraform plan service account email."
  value       = google_service_account.tf_plan.email
}

output "tf_apply_staging_service_account_email" {
  description = "Terraform apply service account email for staging."
  value       = google_service_account.tf_apply_staging.email
}

output "tf_apply_production_service_account_email" {
  description = "Terraform apply service account email for production."
  value       = google_service_account.tf_apply_production.email
}

output "cd_deploy_staging_service_account_email" {
  description = "CD deploy service account email for staging."
  value       = google_service_account.cd_deploy_staging.email
}

output "cd_deploy_production_service_account_email" {
  description = "CD deploy service account email for production."
  value       = google_service_account.cd_deploy_production.email
}
