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
  description = "Short ID of the Memorystore for Valkey instance, which its metrics are labelled with."
  value       = google_memorystore_instance.valkey.instance_id
}

output "valkey_endpoints" {
  description = "PSC endpoints for connecting to Memorystore for Valkey."
  value       = google_memorystore_instance.valkey.endpoints
}

output "valkey_server_ca_pem" {
  description = "PEM CA certificate bundle for Memorystore for Valkey TLS server verification."
  value = join("\n", flatten([
    for ca in google_memorystore_instance.valkey.managed_server_ca : [
      for cert_set in ca.ca_certs : cert_set.certificates
    ]
  ]))
}

output "secret_ids" {
  description = "Map of logical secret keys to their Secret Manager secret_id values."
  value       = { for k, v in google_secret_manager_secret.secrets : k => v.secret_id }

  depends_on = [google_secret_manager_secret_iam_member.accessors]
}

output "provider_auth_secret_ids" {
  description = "Map of provider auth variables (SOLANA_GRPC_AUTH) to their Secret Manager secret_id values."
  value       = { for variable, key in local.provider_auth_secrets : variable => google_secret_manager_secret.secrets[key].secret_id }

  depends_on = [google_secret_manager_secret_iam_member.accessors]
}
