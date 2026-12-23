mock_provider "google" {
  override_during = plan

  mock_resource "google_compute_global_address" {
    defaults = {
      address = "10.208.32.0"
    }
  }
}
mock_provider "google-beta" {}
mock_provider "cloudflare" {}

variables {
  project_id           = "test-project"
  region               = "us-central1"
  environment          = "live"
  cloudrun_subnet_cidr = "10.10.0.0/20"
  psa_prefix_length    = 20
}

run "worker_reaches_postgres" {
  command = plan
  module {
    source = "../modules/gcp/network"
  }

  assert {
    condition     = google_compute_firewall.allow_worker_postgres.destination_ranges == toset(["10.208.32.0/20"])
    error_message = "Postgres lives in the Private Services Access range."
  }
  assert {
    condition     = one(google_compute_firewall.allow_worker_postgres.allow).protocol == "tcp" && one(google_compute_firewall.allow_worker_postgres.allow).ports == tolist(["5432"])
    error_message = "Only the Postgres port may be open."
  }
}

run "worker_reaches_valkey" {
  command = plan
  module {
    source = "../modules/gcp/network"
  }

  assert {
    condition     = google_compute_firewall.allow_worker_valkey.destination_ranges == toset(["10.10.0.0/20"])
    error_message = "Valkey's PSC endpoints live in the Cloud Run subnet."
  }
  assert {
    condition     = one(google_compute_firewall.allow_worker_valkey.allow).protocol == "tcp" && one(google_compute_firewall.allow_worker_valkey.allow).ports == tolist(["6379"])
    error_message = "Only the Valkey port may be open."
  }
}

run "worker_reaches_nothing_else_in_the_vpc" {
  command = plan
  module {
    source = "../modules/gcp/network"
  }

  assert {
    condition     = google_compute_firewall.deny_worker_egress.destination_ranges == toset(["0.0.0.0/0"]) && one(google_compute_firewall.deny_worker_egress.deny).protocol == "all"
    error_message = "Everything that is not explicitly allowed must be denied."
  }
  assert {
    condition = alltrue([
      for rule in [google_compute_firewall.allow_worker_postgres, google_compute_firewall.allow_worker_valkey] :
      rule.priority < google_compute_firewall.deny_worker_egress.priority
    ])
    error_message = "The allow rules must win over the deny rule."
  }
}

run "worker_rules_target_the_exported_tag" {
  command = plan
  module {
    source = "../modules/gcp/network"
  }

  assert {
    condition = alltrue([
      for rule in [
        google_compute_firewall.allow_worker_postgres,
        google_compute_firewall.allow_worker_valkey,
        google_compute_firewall.deny_worker_egress,
      ] : rule.direction == "EGRESS" && rule.target_tags == toset([output.worker_network_tag])
    ])
    error_message = "All worker rules must be egress rules on the tag the worker pool receives."
  }
}
