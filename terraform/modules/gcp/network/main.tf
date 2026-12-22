locals {
  name_prefix = var.environment == "live" ? "zkpay" : "zkpay-${var.environment}"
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

# Subnet for Cloud Run Direct VPC egress (api, monitor, sweeper, relay, migrate)
resource "google_compute_subnetwork" "cloudrun" {
  project                  = var.project_id
  name                     = "${local.name_prefix}-cloudrun"
  region                   = var.region
  network                  = google_compute_network.vpc.id
  ip_cidr_range            = var.cloudrun_subnet_cidr
  private_ip_google_access = true
}

# Dedicated internal subnet for the Smokescreen SSRF egress proxy (WH-04)
resource "google_compute_subnetwork" "smokescreen" {
  project                  = var.project_id
  name                     = "${local.name_prefix}-smokescreen"
  region                   = var.region
  network                  = google_compute_network.vpc.id
  ip_cidr_range            = var.proxy_subnet_cidr
  private_ip_google_access = true
}

# Private Services Access range for Cloud SQL (PostgreSQL 18) and private Google services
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

# Cloud Router & Cloud NAT for controlled egress (RPC providers, Cloudflare DO publish, Smokescreen)
resource "google_compute_router" "nat" {
  project = var.project_id
  name    = "${local.name_prefix}-router"
  region  = var.region
  network = google_compute_network.vpc.id
}

resource "google_compute_router_nat" "nat" {
  project                            = var.project_id
  name                               = "${local.name_prefix}-nat"
  router                             = google_compute_router.nat.name
  region                             = var.region
  nat_ip_allocate_option             = "AUTO_ONLY"
  source_subnetwork_ip_ranges_to_nat = "ALL_SUBNETWORKS_ALL_IP_RANGES"

  log_config {
    enable = true
    filter = "ERRORS_ONLY"
  }
}

# Firewall rules: deny all unexpected ingress; allow only Cloud Run relay -> Smokescreen proxy + GCP health checks
resource "google_compute_firewall" "allow_relay_to_smokescreen" {
  project = var.project_id
  name    = "${local.name_prefix}-allow-relay-smokescreen"
  network = google_compute_network.vpc.id

  direction     = "INGRESS"
  priority      = 1000
  source_ranges = [var.cloudrun_subnet_cidr]
  target_tags   = ["smokescreen"]

  allow {
    protocol = "tcp"
    ports    = [tostring(var.smokescreen_port)]
  }
}

resource "google_compute_firewall" "allow_gcp_healthcheck_smokescreen" {
  project = var.project_id
  name    = "${local.name_prefix}-allow-hc-smokescreen"
  network = google_compute_network.vpc.id

  direction     = "INGRESS"
  priority      = 1000
  source_ranges = ["35.191.0.0/16", "130.211.0.0/22"]
  target_tags   = ["smokescreen"]

  allow {
    protocol = "tcp"
    ports    = [tostring(var.smokescreen_port)]
  }
}

# Block Smokescreen from ever connecting to RFC1918, link-local, or GCP metadata endpoints (defense-in-depth, WH-04)
resource "google_compute_firewall" "deny_smokescreen_private_egress" {
  project = var.project_id
  name    = "${local.name_prefix}-deny-smokescreen-private"
  network = google_compute_network.vpc.id

  direction   = "EGRESS"
  priority    = 900
  target_tags = ["smokescreen"]
  destination_ranges = [
    "10.0.0.0/8",
    "172.16.0.0/12",
    "192.168.0.0/16",
    "169.254.0.0/16",
    "100.64.0.0/10",
  ]

  deny {
    protocol = "all"
  }
}

resource "google_compute_firewall" "allow_relay_to_smokescreen_egress" {
  project = var.project_id
  name    = "${local.name_prefix}-allow-relay-egress-smokescreen"
  network = google_compute_network.vpc.id

  direction          = "EGRESS"
  priority           = 900
  target_tags        = ["relay"]
  destination_ranges = [var.proxy_subnet_cidr]

  allow {
    protocol = "tcp"
    ports    = [tostring(var.smokescreen_port)]
  }
}

resource "google_compute_firewall" "allow_relay_private_and_google_egress" {
  project = var.project_id
  name    = "${local.name_prefix}-allow-relay-egress-internal"
  network = google_compute_network.vpc.id

  direction   = "EGRESS"
  priority    = 910
  target_tags = ["relay"]
  destination_ranges = [
    var.cloudrun_subnet_cidr,
    "${google_compute_global_address.psa_range.address}/${google_compute_global_address.psa_range.prefix_length}",
    "199.36.153.4/30",
    "199.36.153.8/30",
  ]

  allow {
    protocol = "tcp"
  }
}

resource "google_compute_firewall" "deny_relay_direct_internet_egress" {
  project = var.project_id
  name    = "${local.name_prefix}-deny-relay-egress-internet"
  network = google_compute_network.vpc.id

  direction          = "EGRESS"
  priority           = 1000
  target_tags        = ["relay"]
  destination_ranges = ["0.0.0.0/0"]

  deny {
    protocol = "all"
  }
}
