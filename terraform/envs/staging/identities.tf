locals {
  staging_apis = toset([
    "artifactregistry.googleapis.com",
    "certificatemanager.googleapis.com",
    "cloudkms.googleapis.com",
    "compute.googleapis.com",
    "containeranalysis.googleapis.com",
    "logging.googleapis.com",
    "memorystore.googleapis.com",
    "monitoring.googleapis.com",
    "networkconnectivity.googleapis.com",
    "networksecurity.googleapis.com",
    "run.googleapis.com",
    "secretmanager.googleapis.com",
    "servicenetworking.googleapis.com",
    "sqladmin.googleapis.com",
  ])

  runtime_roles = {
    api         = "zkpay staging API runtime SA (zero KMS permissions)"
    monitor     = "zkpay staging monitor runtime SA (zero KMS permissions)"
    sweeper     = "zkpay staging sweeper runtime SA (KMS sweep keys)"
    relay       = "zkpay staging relay runtime SA (KMS EVM webhook key only)"
    migrate     = "zkpay staging DB migration job SA"
    smokescreen = "zkpay staging Smokescreen webhook proxy SA"
  }
}

resource "google_project_service" "apis" {
  for_each = local.staging_apis

  project            = var.project_id
  service            = each.value
  disable_on_destroy = false
}

resource "google_service_account" "runtime" {
  for_each = local.runtime_roles

  project      = var.project_id
  account_id   = "zkpay-staging-${each.key}"
  display_name = each.value
  depends_on   = [google_project_service.apis]
}

# Allow CD deploy SA to attach the 5 backend runtime service accounts (never smokescreen)
resource "google_service_account_iam_member" "cd_act_as_runtime" {
  for_each = toset(["api", "monitor", "sweeper", "relay", "migrate"])

  service_account_id = google_service_account.runtime[each.key].name
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:${var.cd_deploy_service_account_email}"
}

# Allow runtime SAs to emit OpenTelemetry metrics and structured JSON logs
resource "google_project_iam_member" "runtime_metric_writer" {
  for_each = toset(["api", "monitor", "sweeper", "relay"])

  project = var.project_id
  role    = "roles/monitoring.metricWriter"
  member  = "serviceAccount:${google_service_account.runtime[each.key].email}"
}

resource "google_project_iam_member" "runtime_log_writer" {
  for_each = toset(["api", "monitor", "sweeper", "relay", "migrate"])

  project = var.project_id
  role    = "roles/logging.logWriter"
  member  = "serviceAccount:${google_service_account.runtime[each.key].email}"
}
