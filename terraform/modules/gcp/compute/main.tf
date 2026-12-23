# =============================================================================
# Backend Compute: Artifact Registry, Cloud Run service, worker pools and jobs
#
# Everything runs from one immutable version-tagged distroless image:
#   - `api`             : service, stateless HTTP, request-based billing
#   - `monitor`         : worker pool, chain block/checkpoint followers
#   - `worker`          : worker pool, sweeper and relay in one process
#   - `migrate`         : job, expand-only migrations, run first by CD
#   - `check-readiness` : job, waits for worker heartbeats after a rollout
#
# Only private destinations enter the VPC; public traffic leaves from Cloud Run
# directly. CD owns running image tags via `lifecycle { ignore_changes }` so
# `terraform apply` never reverts a deployed release.
# =============================================================================

locals {
  name_prefix       = var.environment == "live" ? "zkpay" : "zkpay-${var.environment}"
  app_image         = "${var.region}-docker.pkg.dev/${var.project_id}/${google_artifact_registry_repository.backend.repository_id}/zkpay-app:${var.bootstrap_app_image_tag}"
  webhook_key_names = length(var.kms_webhook_key_names) > 0 ? var.kms_webhook_key_names : [var.kms_key_version_names.evm]

  plain_env = {
    api = {
      NODE_ENV                 = "production"
      NETWORK_ENV              = var.network_env
      ENABLED_NETWORKS         = var.enabled_networks
      ISSUANCE_CLOSED_NETWORKS = var.issuance_closed_networks
      PAY_ORIGIN               = var.pay_origin
      JWT_ISSUER               = var.jwt_issuer
      REALTIME_WS_URL          = replace(var.realtime_publish_base_url, "https://", "wss://")
      CORS_ORIGINS             = var.cors_allowed_origins
      TRUST_PROXY_HOPS         = tostring(var.trust_proxy_hops)
      REDIS_TLS_CA_CERT        = var.valkey_server_ca_pem
    }
    monitor = {
      NODE_ENV          = "production"
      NETWORK_ENV       = var.network_env
      PROBE_PORT        = "8081"
      ENABLED_NETWORKS  = var.enabled_networks
      REDIS_TLS_CA_CERT = var.valkey_server_ca_pem
    }
    worker = {
      NODE_ENV                = "production"
      NETWORK_ENV             = var.network_env
      PROBE_PORT              = "8081"
      ENABLED_NETWORKS        = var.enabled_networks
      SIGNER_BACKEND          = "kms"
      KMS_EVM_KEY_NAME        = var.kms_key_version_names.evm
      KMS_SUI_KEY_NAME        = var.kms_key_version_names.sui
      KMS_SOLANA_KEY_NAME     = var.kms_key_version_names.solana
      KMS_WEBHOOK_KEY_NAME    = var.kms_key_version_names.evm
      KMS_WEBHOOK_KEY_NAMES   = join(",", local.webhook_key_names)
      REALTIME_PUSH_URL       = var.realtime_publish_base_url
      REALTIME_PUSH_AUTH_MODE = "gcp_oidc"
      REDIS_TLS_CA_CERT       = var.valkey_server_ca_pem
    }
    migrate = {
      NODE_ENV = "production"
    }
    check_readiness = {
      NODE_ENV          = "production"
      REDIS_TLS_CA_CERT = var.valkey_server_ca_pem
    }
  }

  required_secret_env = {
    api = {
      DATABASE_URL   = "database-url-app"
      REDIS_URL      = "redis-url"
      JWT_SECRET     = "jwt-secret"
      IP_HASH_PEPPER = "ip-hash-pepper"
    }
    monitor = {
      DATABASE_URL = "database-url-app"
      REDIS_URL    = "redis-url"
    }
    worker = {
      DATABASE_URL = "database-url-app"
      REDIS_URL    = "redis-url"
    }
    migrate = {
      DATABASE_URL = "database-url-migrate"
    }
    check_readiness = {
      REDIS_URL = "redis-url"
    }
  }

  optional_secret_env = {
    api = {
      RPC_CONFIG_JSON     = "rpc-config-json"
      NOTIFY_MAIL_API_KEY = "notify-mail-api-key"
      SCAM_INTEL_API_KEY  = "scam-intel-api-key"
    }
    monitor = {
      RPC_CONFIG_JSON = "rpc-config-json"
    }
    worker = {
      RPC_CONFIG_JSON     = "rpc-config-json"
      NOTIFY_MAIL_API_KEY = "notify-mail-api-key"
    }
    migrate         = {}
    check_readiness = {}
  }

  secret_env = {
    for workload, required in local.required_secret_env : workload => merge(
      { for name, key in required : name => var.secret_ids[key] },
      { for name, key in local.optional_secret_env[workload] : name => var.secret_ids[key] if contains(keys(var.secret_ids), key) },
    )
  }
}

# ---------------------------------------------------------------------------
# Artifact Registry (immutable version tags)
# ---------------------------------------------------------------------------

resource "google_artifact_registry_repository" "backend" {
  project       = var.project_id
  location      = var.region
  repository_id = "${local.name_prefix}-backend"
  description   = "Immutable version-tagged distroless images for zkpay v2 backend (D-177)."
  format        = "DOCKER"
  labels        = var.labels

  docker_config {
    immutable_tags = true
  }

  cleanup_policies {
    id     = "keep-recent-releases"
    action = "KEEP"
    most_recent_versions {
      keep_count = 30
    }
  }
}

# Allow all runtime service accounts to pull from Artifact Registry
resource "google_artifact_registry_repository_iam_member" "runtime_readers" {
  for_each = toset(values(var.service_account_emails))

  project    = var.project_id
  location   = google_artifact_registry_repository.backend.location
  repository = google_artifact_registry_repository.backend.name
  role       = "roles/artifactregistry.reader"
  member     = "serviceAccount:${each.value}"
}

# ---------------------------------------------------------------------------
# `api` service
# ---------------------------------------------------------------------------

resource "google_cloud_run_v2_service" "api" {
  project             = var.project_id
  name                = "${local.name_prefix}-api"
  location            = var.region
  ingress             = "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER"
  deletion_protection = var.deletion_protection
  labels              = merge(var.labels, { role = "api" })

  scaling {
    max_instance_count = var.api_max_instances
  }

  template {
    service_account = var.service_account_emails.api
    timeout         = "60s"

    scaling {
      min_instance_count = var.api_min_instances
      max_instance_count = var.api_max_instances
    }

    vpc_access {
      egress = "PRIVATE_RANGES_ONLY"
      network_interfaces {
        network    = var.vpc_name
        subnetwork = var.cloudrun_subnet_name
        tags       = ["api"]
      }
    }

    containers {
      image = local.app_image
      args  = ["api"]

      ports {
        container_port = 8080
      }

      resources {
        limits = {
          cpu    = "1"
          memory = "512Mi"
        }
        cpu_idle          = true
        startup_cpu_boost = true
      }

      dynamic "env" {
        for_each = local.plain_env.api
        content {
          name  = env.key
          value = env.value
        }
      }
      dynamic "env" {
        for_each = local.secret_env.api
        content {
          name = env.key
          value_source {
            secret_key_ref {
              secret  = env.value
              version = "latest"
            }
          }
        }
      }

      startup_probe {
        http_get {
          path = "/readyz"
          port = 8080
        }
        initial_delay_seconds = 5
        period_seconds        = 5
        timeout_seconds       = 3
        failure_threshold     = 12
      }

      liveness_probe {
        http_get {
          path = "/livez"
          port = 8080
        }
        period_seconds    = 15
        timeout_seconds   = 3
        failure_threshold = 3
      }
    }
  }

  lifecycle {
    ignore_changes = [
      template[0].containers[0].image,
      client,
      client_version,
    ]
  }
}

# Allow the external ALB (via Serverless NEG) to invoke `api` publicly;
# direct `.run.app` access stays blocked by `INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER`.
resource "google_cloud_run_v2_service_iam_member" "api_public_invoker" {
  project  = var.project_id
  location = google_cloud_run_v2_service.api.location
  name     = google_cloud_run_v2_service.api.name
  role     = "roles/run.invoker"
  member   = "allUsers"
}

# ---------------------------------------------------------------------------
# `monitor` worker pool
# ---------------------------------------------------------------------------

resource "google_cloud_run_v2_worker_pool" "monitor" {
  project             = var.project_id
  name                = "${local.name_prefix}-monitor"
  location            = var.region
  deletion_protection = var.deletion_protection
  labels              = merge(var.labels, { role = "monitor" })

  scaling {
    scaling_mode          = "MANUAL"
    manual_instance_count = 1
  }

  template {
    service_account = var.service_account_emails.monitor

    vpc_access {
      egress = "PRIVATE_RANGES_ONLY"
      network_interfaces {
        network    = var.vpc_name
        subnetwork = var.cloudrun_subnet_name
        tags       = ["monitor"]
      }
    }

    containers {
      image = local.app_image
      args  = ["monitor"]

      resources {
        limits = {
          cpu    = "1"
          memory = "1Gi"
        }
      }

      dynamic "env" {
        for_each = local.plain_env.monitor
        content {
          name  = env.key
          value = env.value
        }
      }
      dynamic "env" {
        for_each = local.secret_env.monitor
        content {
          name = env.key
          value_source {
            secret_key_ref {
              secret  = env.value
              version = "latest"
            }
          }
        }
      }

      startup_probe {
        http_get {
          path = "/readyz"
          port = 8081
        }
        initial_delay_seconds = 5
        period_seconds        = 5
        timeout_seconds       = 3
        failure_threshold     = 12
      }

      liveness_probe {
        http_get {
          path = "/livez"
          port = 8081
        }
        period_seconds    = 15
        timeout_seconds   = 3
        failure_threshold = 3
      }
    }
  }

  lifecycle {
    ignore_changes = [
      template[0].containers[0].image,
      client,
      client_version,
    ]
  }
}

# ---------------------------------------------------------------------------
# `worker` worker pool (sweeper + relay)
# ---------------------------------------------------------------------------

# Replaces the old sweeper pool in place, so Terraform destroys it before it creates
# this one and the two never run together. Remove once every state has applied it.
moved {
  from = google_cloud_run_v2_worker_pool.sweeper
  to   = google_cloud_run_v2_worker_pool.worker
}

resource "google_cloud_run_v2_worker_pool" "worker" {
  project             = var.project_id
  name                = "${local.name_prefix}-worker"
  location            = var.region
  deletion_protection = var.deletion_protection
  labels              = merge(var.labels, { role = "worker" })

  scaling {
    scaling_mode = "MANUAL"
    # Never raise this: two sweepers running at once are not safe yet.
    manual_instance_count = 1
  }

  template {
    service_account = var.service_account_emails.worker

    vpc_access {
      egress = "PRIVATE_RANGES_ONLY"
      network_interfaces {
        network    = var.vpc_name
        subnetwork = var.cloudrun_subnet_name
        tags       = [var.worker_network_tag]
      }
    }

    containers {
      image = local.app_image
      args  = ["sweeper", "relay"]

      resources {
        limits = {
          cpu    = "1"
          memory = "1Gi"
        }
      }

      dynamic "env" {
        for_each = local.plain_env.worker
        content {
          name  = env.key
          value = env.value
        }
      }
      dynamic "env" {
        for_each = local.secret_env.worker
        content {
          name = env.key
          value_source {
            secret_key_ref {
              secret  = env.value
              version = "latest"
            }
          }
        }
      }

      startup_probe {
        http_get {
          path = "/readyz"
          port = 8081
        }
        initial_delay_seconds = 5
        period_seconds        = 5
        timeout_seconds       = 3
        failure_threshold     = 12
      }

      liveness_probe {
        http_get {
          path = "/livez"
          port = 8081
        }
        period_seconds    = 15
        timeout_seconds   = 3
        failure_threshold = 3
      }
    }
  }

  lifecycle {
    ignore_changes = [
      template[0].containers[0].image,
      client,
      client_version,
    ]
  }
}

# ---------------------------------------------------------------------------
# Jobs run by CD
# ---------------------------------------------------------------------------

resource "google_cloud_run_v2_job" "migrate" {
  project             = var.project_id
  name                = "${local.name_prefix}-migrate"
  location            = var.region
  deletion_protection = var.deletion_protection
  labels              = merge(var.labels, { role = "migrate" })

  template {
    task_count = 1

    template {
      service_account = var.service_account_emails.migrate
      timeout         = "600s"
      max_retries     = 0

      vpc_access {
        egress = "PRIVATE_RANGES_ONLY"
        network_interfaces {
          network    = var.vpc_name
          subnetwork = var.cloudrun_subnet_name
          tags       = ["migrate"]
        }
      }

      containers {
        image = local.app_image
        args  = ["migrate"]

        resources {
          limits = {
            cpu    = "1"
            memory = "512Mi"
          }
        }

        dynamic "env" {
          for_each = local.plain_env.migrate
          content {
            name  = env.key
            value = env.value
          }
        }
        dynamic "env" {
          for_each = local.secret_env.migrate
          content {
            name = env.key
            value_source {
              secret_key_ref {
                secret  = env.value
                version = "latest"
              }
            }
          }
        }
      }
    }
  }

  lifecycle {
    ignore_changes = [
      template[0].template[0].containers[0].image,
      client,
      client_version,
    ]
  }
}

resource "google_cloud_run_v2_job" "check_readiness" {
  project             = var.project_id
  name                = "${local.name_prefix}-check-readiness"
  location            = var.region
  deletion_protection = var.deletion_protection
  labels              = merge(var.labels, { role = "check-readiness" })

  template {
    task_count = 1

    template {
      service_account = var.service_account_emails.monitor
      timeout         = "360s"
      max_retries     = 0

      vpc_access {
        egress = "PRIVATE_RANGES_ONLY"
        network_interfaces {
          network    = var.vpc_name
          subnetwork = var.cloudrun_subnet_name
          tags       = ["monitor"]
        }
      }

      containers {
        image = local.app_image
        args  = ["check-readiness"]

        resources {
          limits = {
            cpu    = "1"
            memory = "512Mi"
          }
        }

        dynamic "env" {
          for_each = local.plain_env.check_readiness
          content {
            name  = env.key
            value = env.value
          }
        }
        dynamic "env" {
          for_each = local.secret_env.check_readiness
          content {
            name = env.key
            value_source {
              secret_key_ref {
                secret  = env.value
                version = "latest"
              }
            }
          }
        }
      }
    }
  }

  lifecycle {
    ignore_changes = [
      template[0].template[0].containers[0].image,
      client,
      client_version,
    ]
  }
}
