locals {
  name_prefix        = var.environment == "live" ? "zkpay" : "zkpay-${var.environment}"
  worker_network_tag = "worker"
}

# Static global IPv4 reserved for the external HTTPS load balancer (exported to modules/cloudflare-edge)
resource "google_compute_global_address" "api_origin" {
  project    = var.project_id
  name       = "${local.name_prefix}-api-ip"
  ip_version = "IPV4"
}

resource "google_compute_network" "vpc" {
  project                         = var.project_id
  name                            = "${local.name_prefix}-vpc"
  auto_create_subnetworks         = false
  routing_mode                    = "REGIONAL"
  delete_default_routes_on_create = false
}

# Subnet for Cloud Run Direct VPC egress (services, worker pools and jobs)
resource "google_compute_subnetwork" "cloudrun" {
  project                  = var.project_id
  name                     = "${local.name_prefix}-cloudrun"
  region                   = var.region
  network                  = google_compute_network.vpc.id
  ip_cidr_range            = var.cloudrun_subnet_cidr
  private_ip_google_access = true
}

# Private Services Access range for Cloud SQL (PostgreSQL 18)
resource "google_compute_global_address" "psa_range" {
  project       = var.project_id
  name          = "${local.name_prefix}-psa-range"
  purpose       = "VPC_PEERING"
  address_type  = "INTERNAL"
  prefix_length = var.psa_prefix_length
  network       = google_compute_network.vpc.id
}

resource "google_service_networking_connection" "psa" {
  network                 = google_compute_network.vpc.id
  service                 = "servicenetworking.googleapis.com"
  reserved_peering_ranges = [google_compute_global_address.psa_range.name]
}

# Private Service Connect (PSC) service connection policy for Memorystore for Valkey
resource "google_network_connectivity_service_connection_policy" "memorystore" {
  project       = var.project_id
  name          = "${local.name_prefix}-valkey-psc"
  location      = var.region
  service_class = "gcp-memorystore"
  network       = google_compute_network.vpc.id

  psc_config {
    subnetworks = [google_compute_subnetwork.cloudrun.id]
  }
}

# ---------------------------------------------------------------------------
# Second layer behind the webhook SSRF guard: from the VPC, the worker reaches
# Postgres and Valkey and nothing else.
# ---------------------------------------------------------------------------

resource "google_compute_firewall" "allow_worker_postgres" {
  project = var.project_id
  name    = "${local.name_prefix}-allow-worker-postgres"
  network = google_compute_network.vpc.id

  direction          = "EGRESS"
  priority           = 1000
  target_tags        = [local.worker_network_tag]
  destination_ranges = ["${google_compute_global_address.psa_range.address}/${google_compute_global_address.psa_range.prefix_length}"]

  allow {
    protocol = "tcp"
    ports    = ["5432"]
  }
}

# Valkey's PSC endpoints take addresses from the Cloud Run subnet.
resource "google_compute_firewall" "allow_worker_valkey" {
  project = var.project_id
  name    = "${local.name_prefix}-allow-worker-valkey"
  network = google_compute_network.vpc.id

  direction          = "EGRESS"
  priority           = 1000
  target_tags        = [local.worker_network_tag]
  destination_ranges = [google_compute_subnetwork.cloudrun.ip_cidr_range]

  allow {
    protocol = "tcp"
    ports    = ["6379"]
  }
}

resource "google_compute_firewall" "deny_worker_egress" {
  project = var.project_id
  name    = "${local.name_prefix}-deny-worker-egress"
  network = google_compute_network.vpc.id

  direction          = "EGRESS"
  priority           = 2000
  target_tags        = [local.worker_network_tag]
  destination_ranges = ["0.0.0.0/0"]

  deny {
    protocol = "all"
  }
}
