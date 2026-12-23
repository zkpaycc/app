output "service_account_email" {
  description = "Dedicated least-privilege Cloud Build deploy service account email."
  value       = google_service_account.cloudbuild.email
}

output "trigger_id" {
  description = "Cloud Build live deploy trigger resource ID."
  value       = google_cloudbuild_trigger.deploy_live.trigger_id
}

output "repository_id" {
  description = "Cloud Build 2nd-gen repository resource ID."
  value       = google_cloudbuildv2_repository.app.id
}

output "approval_integration_name" {
  description = "GCP Application Integration workflow name for PENDING deploy approval emails (when enabled)."
  value       = length(google_integrations_client.approval_notifier) > 0 ? "${local.name_prefix}-deploy-approval-email" : null
}
