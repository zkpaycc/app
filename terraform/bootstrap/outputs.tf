output "state_bucket_name" {
  description = "GCS bucket storing Terraform state for the unified live stack."
  value       = google_storage_bucket.tfstate.name
}
