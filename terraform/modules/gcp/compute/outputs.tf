output "artifact_registry_repository" {
  description = "Full Artifact Registry Docker repository path."
  value       = "${var.region}-docker.pkg.dev/${var.project_id}/${google_artifact_registry_repository.backend.repository_id}"
}

output "artifact_registry_repository_id" {
  description = "Artifact Registry Docker repository ID."
  value       = google_artifact_registry_repository.backend.repository_id
}

output "api_service_name" {
  description = "Cloud Run v2 service name for `api` (attached to Serverless NEG)."
  value       = google_cloud_run_v2_service.api.name
}

output "monitor_worker_pool_name" {
  description = "Cloud Run v2 worker pool name for `monitor`."
  value       = google_cloud_run_v2_worker_pool.monitor.name
}

output "sweeper_worker_pool_name" {
  description = "Cloud Run v2 worker pool name for `sweeper`."
  value       = google_cloud_run_v2_worker_pool.sweeper.name
}

output "relay_worker_pool_name" {
  description = "Cloud Run v2 worker pool name for `relay`."
  value       = google_cloud_run_v2_worker_pool.relay.name
}

output "migrate_job_name" {
  description = "Cloud Run v2 job name for expand-only database migrations."
  value       = google_cloud_run_v2_job.migrate.name
}

output "check_readiness_job_name" {
  description = "Cloud Run v2 job name verifying worker Redis heartbeats after rollout."
  value       = google_cloud_run_v2_job.check_readiness.name
}

output "smokescreen_proxy_url" {
  description = "Internal HTTP proxy URL for Smokescreen SSRF egress filtering."
  value       = local.smokescreen_proxy_url
}
