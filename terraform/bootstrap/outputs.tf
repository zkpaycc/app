output "state_bucket_name" {
  description = "GCS bucket storing Terraform state for the unified live stack."
  value       = google_storage_bucket.tfstate.name
}

output "plan_wif_provider_name" {
  description = "Full Workload Identity Provider resource name for PR read-only Terraform plans."
  value       = google_iam_workload_identity_pool_provider.github_plan.name
}

output "deploy_wif_provider_name" {
  description = "Full Workload Identity Provider resource name for main-branch CD deploys and manual Terraform applies."
  value       = google_iam_workload_identity_pool_provider.github_deploy.name
}

output "tf_plan_service_account_email" {
  description = "Read-only Terraform plan service account email."
  value       = google_service_account.tf_plan.email
}

output "tf_apply_service_account_email" {
  description = "Terraform apply service account email."
  value       = google_service_account.tf_apply.email
}

output "cd_deploy_service_account_email" {
  description = "CD deploy service account email."
  value       = google_service_account.cd_deploy.email
}
