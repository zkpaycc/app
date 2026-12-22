# =============================================================================
# Backend Compute: Artifact Registry, 4-Process Cloud Run + Migrate Job +
# Internal Smokescreen SSRF Egress Proxy (D-137, D-167, D-177, OPS-05, WH-04)
#
# Processes run from ONE immutable version-tagged distroless image:
#   - `api`     : Cloud Run Service (100% stateless short-lived HTTP, 60 s timeout)
#   - `monitor` : Cloud Run Worker Pool (chain block/checkpoint followers)
#   - `sweeper` : Cloud Run Worker Pool (BullMQ 6 sweep + prefund workers + KMS)
#   - `relay`   : Cloud Run Worker Pool (BullMQ 6 webhook + Cloudflare DO push)
#   - `migrate` : Cloud Run Job (`dist/main.js migrate`, run first by CD)
#
# CD owns running image tags via `lifecycle { ignore_changes }` so `terraform apply`
# never reverts a deployed release.
# =============================================================================

locals {
  name_prefix = var.environment == "live" ? "zkpay" : "zkpay-${var.environment}"
  app_image   = "${var.region}-docker.pkg.dev/${var.project_id}/${google_artifact_registry_repository.backend.repository_id}/zkpay-app:${var.bootstrap_app_image_tag}"

  smokescreen_proxy_url = "http://${google_compute_address.smokescreen_ilb.address}:${var.smokescreen_port}"
  webhook_key_names     = length(var.kms_webhook_key_names) > 0 ? var.kms_webhook_key_names : [var.kms_key_version_names.evm]
}

# ---------------------------------------------------------------------------
# Artifact Registry (immutable version tags; vulnerability scanning enabled)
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
  for_each = toset([
    var.service_account_emails.api,
    var.service_account_emails.monitor,
    var.service_account_emails.sweeper,
    var.service_account_emails.relay,
    var.service_account_emails.migrate,
  ])

  project    = var.project_id
  location   = google_artifact_registry_repository.backend.location
  repository = google_artifact_registry_repository.backend.name
  role       = "roles/artifactregistry.reader"
  member     = "serviceAccount:${each.value}"
}

# ---------------------------------------------------------------------------
# Internal Smokescreen Webhook Egress Proxy (WH-04 SSRF defense-in-depth)
# Runs on a small hardened COS VM behind an internal TCP load balancer so
# Cloud Run `relay` worker pools route all merchant webhook HTTPS requests
# through an independent RFC1918/link-local/metadata-blocking proxy.
# ---------------------------------------------------------------------------

resource "google_compute_address" "smokescreen_ilb" {
  project      = var.project_id
  name         = "${local.name_prefix}-smokescreen-ilb-ip"
  region       = var.region
  subnetwork   = var.smokescreen_subnet_id
  address_type = "INTERNAL"
  purpose      = "GCE_ENDPOINT"
}

resource "google_compute_region_health_check" "smokescreen" {
  project = var.project_id
  name    = "${local.name_prefix}-smokescreen-hc"
  region  = var.region

  tcp_health_check {
    port = var.smokescreen_port
  }
}

resource "google_compute_instance_template" "smokescreen" {
  project      = var.project_id
  name_prefix  = "${local.name_prefix}-smokescreen-"
  machine_type = "e2-micro"
  region       = var.region
  tags         = ["smokescreen"]
  labels       = var.labels

  disk {
    source_image = "projects/cos-cloud/global/images/family/cos-stable"
    auto_delete  = true
    boot         = true
    disk_type    = "pd-balanced"
    disk_size_gb = 10
  }

  network_interface {
    subnetwork = var.smokescreen_subnet_id
    # No external IP: outbound merchant webhook TLS traffic exits via Cloud NAT.
  }

  service_account {
    email  = var.service_account_emails.smokescreen
    scopes = ["https://www.googleapis.com/auth/logging.write", "https://www.googleapis.com/auth/monitoring.write"]
  }

  metadata = {
    enable-oslogin = "TRUE"
    user-data      = <<-EOT
      #cloud-config
      write_files:
        - path: /etc/systemd/system/smokescreen.service
          permissions: 0644
          owner: root
          content: |
            [Unit]
            Description=Stripe Smokescreen SSRF egress proxy
            Requires=docker.service
            After=docker.service network-online.target
            Wants=network-online.target

            [Service]
            Restart=always
            RestartSec=5s
            ExecStartPre=-/usr/bin/docker rm -f smokescreen
            ExecStartPre=/usr/bin/docker pull ${var.smokescreen_image}
            ExecStart=/usr/bin/docker run --rm --name=smokescreen --read-only --cap-drop=ALL --security-opt=no-new-privileges --network=host ${var.smokescreen_image} --listen-ip=0.0.0.0 --listen-port=${var.smokescreen_port} --deny-range=10.0.0.0/8 --deny-range=172.16.0.0/12 --deny-range=192.168.0.0/16 --deny-range=169.254.0.0/16 --deny-range=100.64.0.0/10
            ExecStop=/usr/bin/docker stop -t 10 smokescreen

            [Install]
            WantedBy=multi-user.target
      runcmd:
        - iptables -w -A INPUT -p tcp --dport ${var.smokescreen_port} -j ACCEPT
        - systemctl daemon-reload
        - systemctl enable --now smokescreen.service
    EOT
  }

  shielded_instance_config {
    enable_secure_boot          = true
    enable_vtpm                 = true
    enable_integrity_monitoring = true
  }

  lifecycle {
    create_before_destroy = true
  }
}

resource "google_compute_region_instance_group_manager" "smokescreen" {
  project            = var.project_id
  name               = "${local.name_prefix}-smokescreen-mig"
  region             = var.region
  base_instance_name = "${local.name_prefix}-smokescreen"
  target_size        = var.smokescreen_target_size

  version {
    instance_template = google_compute_instance_template.smokescreen.id
  }

  auto_healing_policies {
    health_check      = google_compute_region_health_check.smokescreen.id
    initial_delay_sec = 60
  }
}

resource "google_compute_region_backend_service" "smokescreen" {
  project               = var.project_id
  name                  = "${local.name_prefix}-smokescreen-bs"
  region                = var.region
  protocol              = "TCP"
  load_balancing_scheme = "INTERNAL"
  health_checks         = [google_compute_region_health_check.smokescreen.id]

  backend {
    group          = google_compute_region_instance_group_manager.smokescreen.instance_group
    balancing_mode = "CONNECTION"
  }
}

resource "google_compute_forwarding_rule" "smokescreen" {
  project               = var.project_id
  name                  = "${local.name_prefix}-smokescreen-ilb"
  region                = var.region
  load_balancing_scheme = "INTERNAL"
  ip_protocol           = "TCP"
  ip_address            = google_compute_address.smokescreen_ilb.address
  ports                 = [tostring(var.smokescreen_port)]
  subnetwork            = var.smokescreen_subnet_id
  backend_service       = google_compute_region_backend_service.smokescreen.id
}

# ---------------------------------------------------------------------------
# 1. `api` — Cloud Run Service (stateless short-lived HTTP, 60 s timeout)
# ---------------------------------------------------------------------------

resource "google_cloud_run_v2_service" "api" {
  project             = var.project_id
  name                = "${local.name_prefix}-api"
  location            = var.region
  ingress             = "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER"
  deletion_protection = var.deletion_protection
  labels              = merge(var.labels, { role = "api" })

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
        cpu_idle          = false
        startup_cpu_boost = true
      }

      env {
        name  = "NODE_ENV"
        value = "production"
      }
      env {
        name  = "NETWORK_ENV"
        value = var.network_env
      }
      env {
        name  = "ZKPAY_ROLE"
        value = "api"
      }
      env {
        name  = "ENABLED_NETWORKS"
        value = var.enabled_networks
      }
      env {
        name  = "ISSUANCE_CLOSED_NETWORKS"
        value = var.issuance_closed_networks
      }
      env {
        name  = "PAY_ORIGIN"
        value = var.pay_origin
      }
      env {
        name  = "JWT_ISSUER"
        value = var.jwt_issuer
      }
      env {
        name  = "REALTIME_WS_URL"
        value = replace(var.realtime_publish_base_url, "https://", "wss://")
      }
      env {
        name  = "CORS_ORIGINS"
        value = var.cors_allowed_origins
      }
      env {
        name  = "TRUST_PROXY_HOPS"
        value = tostring(var.trust_proxy_hops)
      }
      env {
        name  = "REDIS_TLS_CA_CERT"
        value = var.valkey_server_ca_pem
      }
      env {
        name = "DATABASE_URL"
        value_source {
          secret_key_ref {
            secret  = var.secret_ids["database-url-app"]
            version = "latest"
          }
        }
      }
      env {
        name = "REDIS_URL"
        value_source {
          secret_key_ref {
            secret  = var.secret_ids["redis-url"]
            version = "latest"
          }
        }
      }
      env {
        name = "JWT_SECRET"
        value_source {
          secret_key_ref {
            secret  = var.secret_ids["jwt-secret"]
            version = "latest"
          }
        }
      }
      env {
        name = "IP_HASH_PEPPER"
        value_source {
          secret_key_ref {
            secret  = var.secret_ids["ip-hash-pepper"]
            version = "latest"
          }
        }
      }
      dynamic "env" {
        for_each = contains(keys(var.secret_ids), "rpc-config-json") ? [1] : []
        content {
          name = "RPC_CONFIG_JSON"
          value_source {
            secret_key_ref {
              secret  = var.secret_ids["rpc-config-json"]
              version = "latest"
            }
          }
        }
      }
      dynamic "env" {
        for_each = contains(keys(var.secret_ids), "notify-mail-api-key") ? [1] : []
        content {
          name = "NOTIFY_MAIL_API_KEY"
          value_source {
            secret_key_ref {
              secret  = var.secret_ids["notify-mail-api-key"]
              version = "latest"
            }
          }
        }
      }
      dynamic "env" {
        for_each = contains(keys(var.secret_ids), "scam-intel-api-key") ? [1] : []
        content {
          name = "SCAM_INTEL_API_KEY"
          value_source {
            secret_key_ref {
              secret  = var.secret_ids["scam-intel-api-key"]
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
# 2. `monitor` — Cloud Run Worker Pool (block/checkpoint followers)
# ---------------------------------------------------------------------------

resource "google_cloud_run_v2_worker_pool" "monitor" {
  project             = var.project_id
  name                = "${local.name_prefix}-monitor"
  location            = var.region
  deletion_protection = var.deletion_protection
  labels              = merge(var.labels, { role = "monitor" })

  scaling {
    scaling_mode          = "MANUAL"
    manual_instance_count = var.worker_instance_counts.monitor
  }

  template {
    service_account = var.service_account_emails.monitor

    vpc_access {
      egress = "ALL_TRAFFIC"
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

      env {
        name  = "NODE_ENV"
        value = "production"
      }
      env {
        name  = "NETWORK_ENV"
        value = var.network_env
      }
      env {
        name  = "ZKPAY_ROLE"
        value = "monitor"
      }
      env {
        name  = "PROBE_PORT"
        value = "8081"
      }
      env {
        name  = "ENABLED_NETWORKS"
        value = var.enabled_networks
      }
      env {
        name  = "REDIS_TLS_CA_CERT"
        value = var.valkey_server_ca_pem
      }
      env {
        name = "DATABASE_URL"
        value_source {
          secret_key_ref {
            secret  = var.secret_ids["database-url-app"]
            version = "latest"
          }
        }
      }
      env {
        name = "REDIS_URL"
        value_source {
          secret_key_ref {
            secret  = var.secret_ids["redis-url"]
            version = "latest"
          }
        }
      }
      dynamic "env" {
        for_each = contains(keys(var.secret_ids), "rpc-config-json") ? [1] : []
        content {
          name = "RPC_CONFIG_JSON"
          value_source {
            secret_key_ref {
              secret  = var.secret_ids["rpc-config-json"]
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
# 3. `sweeper` — Cloud Run Worker Pool (BullMQ 6 sweeps + prefund + KMS)
# ---------------------------------------------------------------------------

resource "google_cloud_run_v2_worker_pool" "sweeper" {
  project             = var.project_id
  name                = "${local.name_prefix}-sweeper"
  location            = var.region
  deletion_protection = var.deletion_protection
  labels              = merge(var.labels, { role = "sweeper" })

  scaling {
    scaling_mode          = "MANUAL"
    manual_instance_count = var.worker_instance_counts.sweeper
  }

  template {
    service_account = var.service_account_emails.sweeper

    vpc_access {
      egress = "ALL_TRAFFIC"
      network_interfaces {
        network    = var.vpc_name
        subnetwork = var.cloudrun_subnet_name
        tags       = ["sweeper"]
      }
    }

    containers {
      image = local.app_image
      args  = ["sweeper"]

      resources {
        limits = {
          cpu    = "1"
          memory = "1Gi"
        }
      }

      env {
        name  = "NODE_ENV"
        value = "production"
      }
      env {
        name  = "NETWORK_ENV"
        value = var.network_env
      }
      env {
        name  = "ZKPAY_ROLE"
        value = "sweeper"
      }
      env {
        name  = "PROBE_PORT"
        value = "8081"
      }
      env {
        name  = "ENABLED_NETWORKS"
        value = var.enabled_networks
      }
      env {
        name  = "SIGNER_BACKEND"
        value = "kms"
      }
      env {
        name  = "KMS_EVM_KEY_NAME"
        value = var.kms_key_version_names.evm
      }
      env {
        name  = "KMS_SUI_KEY_NAME"
        value = var.kms_key_version_names.sui
      }
      env {
        name  = "KMS_SOLANA_KEY_NAME"
        value = var.kms_key_version_names.solana
      }
      env {
        name  = "REDIS_TLS_CA_CERT"
        value = var.valkey_server_ca_pem
      }
      env {
        name = "DATABASE_URL"
        value_source {
          secret_key_ref {
            secret  = var.secret_ids["database-url-app"]
            version = "latest"
          }
        }
      }
      env {
        name = "REDIS_URL"
        value_source {
          secret_key_ref {
            secret  = var.secret_ids["redis-url"]
            version = "latest"
          }
        }
      }
      dynamic "env" {
        for_each = contains(keys(var.secret_ids), "rpc-config-json") ? [1] : []
        content {
          name = "RPC_CONFIG_JSON"
          value_source {
            secret_key_ref {
              secret  = var.secret_ids["rpc-config-json"]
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
# 4. `relay` — Cloud Run Worker Pool (webhooks via Smokescreen + Cloudflare DO)
# ---------------------------------------------------------------------------

resource "google_cloud_run_v2_worker_pool" "relay" {
  project             = var.project_id
  name                = "${local.name_prefix}-relay"
  location            = var.region
  deletion_protection = var.deletion_protection
  labels              = merge(var.labels, { role = "relay" })

  scaling {
    scaling_mode          = "MANUAL"
    manual_instance_count = var.worker_instance_counts.relay
  }

  template {
    service_account = var.service_account_emails.relay

    vpc_access {
      egress = "ALL_TRAFFIC"
      network_interfaces {
        network    = var.vpc_name
        subnetwork = var.cloudrun_subnet_name
        tags       = ["relay"]
      }
    }

    containers {
      image = local.app_image
      args  = ["relay"]

      resources {
        limits = {
          cpu    = "1"
          memory = "512Mi"
        }
      }

      env {
        name  = "NODE_ENV"
        value = "production"
      }
      env {
        name  = "NETWORK_ENV"
        value = var.network_env
      }
      env {
        name  = "ZKPAY_ROLE"
        value = "relay"
      }
      env {
        name  = "PROBE_PORT"
        value = "8081"
      }
      env {
        name  = "SIGNER_BACKEND"
        value = "kms"
      }
      env {
        name  = "KMS_WEBHOOK_KEY_NAME"
        value = var.kms_key_version_names.evm
      }
      env {
        name  = "KMS_WEBHOOK_KEY_NAMES"
        value = join(",", local.webhook_key_names)
      }
      env {
        name  = "WEBHOOK_EGRESS_PROXY_URL"
        value = local.smokescreen_proxy_url
      }
      env {
        name  = "REALTIME_PUSH_URL"
        value = var.realtime_publish_base_url
      }
      env {
        name  = "REALTIME_PUSH_AUTH_MODE"
        value = "gcp_oidc"
      }
      env {
        name  = "REDIS_TLS_CA_CERT"
        value = var.valkey_server_ca_pem
      }
      env {
        name = "DATABASE_URL"
        value_source {
          secret_key_ref {
            secret  = var.secret_ids["database-url-app"]
            version = "latest"
          }
        }
      }
      env {
        name = "REDIS_URL"
        value_source {
          secret_key_ref {
            secret  = var.secret_ids["redis-url"]
            version = "latest"
          }
        }
      }
      dynamic "env" {
        for_each = contains(keys(var.secret_ids), "notify-mail-api-key") ? [1] : []
        content {
          name = "NOTIFY_MAIL_API_KEY"
          value_source {
            secret_key_ref {
              secret  = var.secret_ids["notify-mail-api-key"]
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
# 5. `migrate` — Cloud Run Job (expand-only migrations run first by CD)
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

        env {
          name  = "NODE_ENV"
          value = "production"
        }
        env {
          name  = "ZKPAY_ROLE"
          value = "migrate"
        }
        env {
          name = "DATABASE_URL"
          value_source {
            secret_key_ref {
              secret  = var.secret_ids["database-url-migrate"]
              version = "latest"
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

        env {
          name  = "NODE_ENV"
          value = "production"
        }
        env {
          name  = "ZKPAY_ROLE"
          value = "check-readiness"
        }
        env {
          name  = "REDIS_TLS_CA_CERT"
          value = var.valkey_server_ca_pem
        }
        env {
          name = "REDIS_URL"
          value_source {
            secret_key_ref {
              secret  = var.secret_ids["redis-url"]
              version = "latest"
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
