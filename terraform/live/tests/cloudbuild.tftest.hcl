mock_provider "google" {}

run "a_person_approves_every_deploy" {
  command = plan
  module {
    source = "../modules/gcp/cloudbuild"
  }
  variables {
    project_id                      = "test-project"
    region                          = "us-central1"
    environment                     = "live"
    github_connection_name          = "test-connection"
    github_repository               = "acme/app"
    artifact_registry_repository    = "registry.example.test/app"
    artifact_registry_repository_id = "app"
    api_hostname                    = "api.example.test"
    api_service_name                = "test-api"
    monitor_worker_pool_name        = "test-monitor"
    worker_pool_name                = "test-worker"
    migrate_job_name                = "test-migrate"
    check_readiness_job_name        = "test-check-readiness"
    runtime_service_account_emails = {
      api     = "api@test-project.iam.gserviceaccount.com"
      monitor = "monitor@test-project.iam.gserviceaccount.com"
      worker  = "worker@test-project.iam.gserviceaccount.com"
      migrate = "migrate@test-project.iam.gserviceaccount.com"
    }
  }

  assert {
    condition     = google_cloudbuild_trigger.deploy_live.approval_config[0].approval_required
    error_message = "A build deploys only after a person has approved it."
  }
  assert {
    condition     = google_cloudbuild_trigger.deploy_live.repository_event_config[0].push[0].branch == "^main$"
    error_message = "Only main is deployed."
  }
  assert {
    condition     = google_cloudbuild_trigger.deploy_live.filename == null && length(google_cloudbuild_trigger.deploy_live.build) == 1
    error_message = "The build steps must live here. In a file of the repo, a commit could change how it gets deployed."
  }
}
