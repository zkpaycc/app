locals {
  name_prefix = var.environment == "live" ? "zkpay" : "zkpay-${var.environment}"

  core_secret_access_matrix = {
    "database-url-app"     = [var.service_account_emails.api, var.service_account_emails.monitor, var.service_account_emails.worker]
    "database-url-migrate" = [var.service_account_emails.migrate]
    "redis-url"            = [var.service_account_emails.api, var.service_account_emails.monitor, var.service_account_emails.worker]
    "jwt-secret"           = [var.service_account_emails.api]
    "ip-hash-pepper"       = [var.service_account_emails.api]
  }

  # SOLANA_GRPC_AUTH => solana-grpc-auth, for every provider that names an auth variable
  provider_auth_secrets = {
    for variable in distinct(flatten([
      for providers in values(jsondecode(var.rpc_config_json).networks) : [
        for provider in providers : provider.auth if can(provider.auth)
      ]
    ])) : variable => replace(lower(variable), "_", "-")
  }

  secret_access_matrix = merge(
    local.core_secret_access_matrix,
    {
      for secret in values(local.provider_auth_secrets) :
      secret => [var.service_account_emails.api, var.service_account_emails.monitor, var.service_account_emails.worker]
    },
  )

  secret_iam_bindings = merge([
    for secret_name, members in local.secret_access_matrix : {
      for idx, email in members : "${secret_name}:${idx}" => {
        secret_name = secret_name
        email       = email
      }
    }
  ]...)
}

# ---------------------------------------------------------------------------
# Cloud SQL for PostgreSQL 18 (private IP only, CMEK, PITR, OPS-03)
# ---------------------------------------------------------------------------

resource "terraform_data" "psa_ready" {
  input = var.psa_connection_id
}

resource "terraform_data" "memorystore_psc_ready" {
  input = var.memorystore_psc_policy_id
}

resource "google_project_service_identity" "cloudsql" {
  provider = google-beta
  project  = var.project_id
  service  = "sqladmin.googleapis.com"
}

resource "google_kms_crypto_key_iam_member" "cloudsql_cmek" {
  crypto_key_id = var.cloudsql_cmek_key_id
  role          = "roles/cloudkms.cryptoKeyEncrypterDecrypter"
  member        = "serviceAccount:${google_project_service_identity.cloudsql.email}"
}

resource "google_sql_database_instance" "postgres" {
  project             = var.project_id
  name                = "${local.name_prefix}-pg18"
  region              = var.region
  database_version    = "POSTGRES_18"
  encryption_key_name = var.cloudsql_cmek_key_id
  deletion_protection = var.postgres_deletion_protection

  settings {
    edition                     = "ENTERPRISE"
    tier                        = var.postgres_tier
    availability_type           = var.postgres_availability_type
    disk_type                   = "PD_SSD"
    disk_autoresize             = true
    disk_autoresize_limit       = 500
    deletion_protection_enabled = var.postgres_deletion_protection
    user_labels                 = var.labels

    ip_configuration {
      ipv4_enabled                                  = false
      private_network                               = var.vpc_id
      enable_private_path_for_google_cloud_services = true
      ssl_mode                                      = "ENCRYPTED_ONLY"
    }

    backup_configuration {
      enabled                        = true
      point_in_time_recovery_enabled = true
      start_time                     = "03:00"
      transaction_log_retention_days = 7

      backup_retention_settings {
        retained_backups = 14
        retention_unit   = "COUNT"
      }
    }

    insights_config {
      query_insights_enabled  = true
      query_plans_per_minute  = 5
      query_string_length     = 1024
      record_application_tags = true
    }

    database_flags {
      name  = "log_min_duration_statement"
      value = "500"
    }

    database_flags {
      name  = "log_lock_waits"
      value = "on"
    }
  }

  depends_on = [
    google_kms_crypto_key_iam_member.cloudsql_cmek,
    terraform_data.psa_ready,
  ]
}

resource "google_sql_database" "zkpay" {
  project  = var.project_id
  instance = google_sql_database_instance.postgres.name
  name     = "zkpay"
}

# Separate least-privilege DB roles (write-only bootstrap password never stored in state; rotated out-of-band into Secret Manager)
resource "google_sql_user" "app" {
  project             = var.project_id
  instance            = google_sql_database_instance.postgres.name
  name                = "zkpay_app"
  type                = "BUILT_IN"
  password_wo         = "bootstrap-rotated-out-of-band-immediately-app"
  password_wo_version = 1

  lifecycle {
    ignore_changes = [password, password_wo, password_wo_version]
  }
}

resource "google_sql_user" "migrate" {
  project             = var.project_id
  instance            = google_sql_database_instance.postgres.name
  name                = "zkpay_migrate"
  type                = "BUILT_IN"
  password_wo         = "bootstrap-rotated-out-of-band-immediately-migrate"
  password_wo_version = 1

  lifecycle {
    ignore_changes = [password, password_wo, password_wo_version]
  }
}

# ---------------------------------------------------------------------------
# Managed Valkey (BullMQ 6, nonces, rate limits, projection cache; OPS-04)
# Explicit maxmemory-policy = noeviction (paired with edge IP rate limits, D-167).
# ---------------------------------------------------------------------------

resource "google_memorystore_instance" "valkey" {
  project                     = var.project_id
  location                    = var.region
  instance_id                 = "${local.name_prefix}-valkey"
  shard_count                 = 1
  replica_count               = var.valkey_replica_count
  node_type                   = var.valkey_node_type
  engine_version              = "VALKEY_9_1"
  mode                        = "CLUSTER_DISABLED"
  transit_encryption_mode     = "SERVER_AUTHENTICATION"
  authorization_mode          = "TOKEN_AUTH"
  deletion_protection_enabled = var.valkey_deletion_protection
  labels                      = var.labels

  desired_auto_created_endpoints {
    network    = var.vpc_id
    project_id = var.project_id
  }

  engine_configs = {
    "maxmemory-policy" = "noeviction"
  }

  depends_on = [
    terraform_data.memorystore_psc_ready,
  ]
}

# ---------------------------------------------------------------------------
# Secret Manager secret shells + strict per-role accessor IAM
# ---------------------------------------------------------------------------

resource "google_secret_manager_secret" "secrets" {
  for_each = local.secret_access_matrix

  project   = var.project_id
  secret_id = "${local.name_prefix}-${each.key}"
  labels    = var.labels

  replication {
    user_managed {
      replicas {
        location = var.region
      }
    }
  }

  # A dropped provider key goes only after the workloads that mount it are updated
  lifecycle {
    create_before_destroy = true
  }
}

resource "google_secret_manager_secret_iam_member" "accessors" {
  for_each = local.secret_iam_bindings

  project   = var.project_id
  secret_id = google_secret_manager_secret.secrets[each.value.secret_name].secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${each.value.email}"

  lifecycle {
    create_before_destroy = true
  }
}
