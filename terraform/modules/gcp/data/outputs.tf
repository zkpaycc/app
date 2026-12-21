output "postgres_instance_name" {
  description = "Cloud SQL PostgreSQL 18 instance name."
  value       = google_sql_database_instance.postgres.name
}

output "postgres_private_ip" {
  description = "Private VPC IPv4 address of the Cloud SQL PostgreSQL 18 instance."
  value       = google_sql_database_instance.postgres.private_ip_address
}

output "postgres_connection_name" {
  description = "Cloud SQL instance connection name."
  value       = google_sql_database_instance.postgres.connection_name
}

output "valkey_instance_id" {
  description = "Memorystore for Valkey instance resource ID."
  value       = google_memorystore_instance.valkey.id
}

output "valkey_endpoints" {
  description = "PSC endpoints for connecting to Memorystore for Valkey."
  value       = google_memorystore_instance.valkey.endpoints
}

output "secret_ids" {
  description = "Map of logical secret keys to their Secret Manager secret_id values."
  value       = { for k, v in google_secret_manager_secret.secrets : k => v.secret_id }
}
