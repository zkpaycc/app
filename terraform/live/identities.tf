locals {
  project_apis = toset([
    "artifactregistry.googleapis.com",
    "certificatemanager.googleapis.com",
    "cloudbuild.googleapis.com",
    "cloudkms.googleapis.com",
    "cloudquotas.googleapis.com",
    "compute.googleapis.com",
    "containeranalysis.googleapis.com",
    "integrations.googleapis.com",
    "logging.googleapis.com",
    "memorystore.googleapis.com",
    "monitoring.googleapis.com",
    "networkconnectivity.googleapis.com",
    "networksecurity.googleapis.com",
    "pubsub.googleapis.com",
    "run.googleapis.com",
    "secretmanager.googleapis.com",
    "servicenetworking.googleapis.com",
    "sqladmin.googleapis.com",
  ])

  runtime_roles = {
    api     = "zkpay API runtime SA (zero KMS permissions)"
    monitor = "zkpay monitor runtime SA (zero KMS permissions)"
    worker  = "zkpay worker runtime SA (KMS operator keys)"
    migrate = "zkpay DB migration job SA"
  }
}

resource "google_project_service" "apis" {
  for_each = local.project_apis

  project            = var.project_id
  service            = each.value
  disable_on_destroy = false
}

resource "google_service_account" "runtime" {
  for_each = local.runtime_roles

  project      = var.project_id
  account_id   = "zkpay-${each.key}"
  display_name = each.value
  depends_on   = [google_project_service.apis]
}

resource "google_project_iam_member" "runtime_metric_writer" {
  for_each = toset(["api", "monitor", "worker"])

  project = var.project_id
  role    = "roles/monitoring.metricWriter"
  member  = "serviceAccount:${google_service_account.runtime[each.key].email}"
}

resource "google_project_iam_member" "runtime_log_writer" {
  for_each = toset(["api", "monitor", "worker", "migrate"])

  project = var.project_id
  role    = "roles/logging.logWriter"
  member  = "serviceAccount:${google_service_account.runtime[each.key].email}"
}
