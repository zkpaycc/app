locals {
  name_prefix               = var.environment == "live" ? "zkpay" : "zkpay-${var.environment}"
  repo_slug                 = replace(var.github_repository, "/", "-")
  approval_emails_enabled   = length(var.approval_notification_emails) > 0
  approval_integration_name = "${local.name_prefix}-deploy-approval-email"

  approval_integration_json = local.approval_emails_enabled ? jsonencode({
    description         = "Send instant deploy approval email via Google Application Integration when Cloud Build enters PENDING."
    runAsServiceAccount = google_service_account.approval_notifier[0].email
    cloudLoggingDetails = {
      enableCloudLogging   = true
      cloudLoggingSeverity = "INFO"
    }
    triggerConfigs = [
      {
        label         = "Cloud Build Events"
        triggerType   = "CLOUD_PUBSUB_EXTERNAL"
        triggerNumber = "1"
        triggerId     = "cloud_pubsub_external_trigger/projects/${var.project_id}/subscriptions/${var.project_id}_${google_pubsub_topic.cloud_builds.name}"
        properties = {
          "IP Project name"   = var.project_id
          "Subscription name" = "${var.project_id}_${google_pubsub_topic.cloud_builds.name}"
          "Service account"   = google_service_account.approval_notifier[0].email
        }
        startTasks = [
          {
            taskId = "1"
          }
        ]
      }
    ]
    taskConfigs = [
      {
        task                  = "JsonnetMapperTask"
        taskId                = "1"
        displayName           = "Format PENDING Approval Email"
        taskExecutionStrategy = "WHEN_ALL_SUCCEED"
        parameters = {
          template = {
            key = "template"
            value = {
              stringValue = templatefile("${path.module}/templates/format-approval-email.jsonnet.tftpl", {
                project_id        = var.project_id
                region            = var.region
                github_repository = var.github_repository
                trigger_id        = google_cloudbuild_trigger.deploy_live.trigger_id
              })
            }
          }
        }
        nextTasks = [
          {
            taskId      = "2"
            condition   = "$should_notify$ = true"
            displayName = "Build is PENDING"
          }
        ]
      },
      {
        task                  = "EmailTask"
        taskId                = "2"
        displayName           = "Send Deploy Approval Email"
        taskExecutionStrategy = "WHEN_ALL_SUCCEED"
        parameters = {
          To = {
            key = "To"
            value = {
              stringArray = {
                stringValues = var.approval_notification_emails
              }
            }
          }
          Cc = {
            key   = "Cc"
            value = { stringArray = {} }
          }
          Bcc = {
            key   = "Bcc"
            value = { stringArray = {} }
          }
          AttachmentPath = {
            key   = "AttachmentPath"
            value = { stringArray = {} }
          }
          Subject = {
            key   = "Subject"
            value = { stringValue = "$email_subject$" }
          }
          BodyFormat = {
            key   = "BodyFormat"
            value = { stringValue = "html" }
          }
          HtmlBody = {
            key   = "HtmlBody"
            value = { stringValue = "$email_html$" }
          }
          TextBody = {
            key   = "TextBody"
            value = { stringValue = "$email_text$" }
          }
          EmailConfigInput = {
            key = "EmailConfigInput"
            value = {
              jsonValue = "{\n  \"@type\": \"type.googleapis.com/enterprise.crm.eventbus.proto.EmailConfig\"\n}"
            }
          }
        }
      }
    ]
    integrationParameters = [
      {
        key         = "CloudPubSubMessage"
        dataType    = "JSON_VALUE"
        displayName = "CloudPubSubMessage"
        isTransient = true
        producer    = "2_1"
      },
      {
        key         = "should_notify"
        dataType    = "BOOLEAN_VALUE"
        displayName = "should_notify"
        defaultValue = {
          booleanValue = false
        }
      },
      {
        key         = "email_subject"
        dataType    = "STRING_VALUE"
        displayName = "email_subject"
        defaultValue = {
          stringValue = ""
        }
      },
      {
        key         = "email_html"
        dataType    = "STRING_VALUE"
        displayName = "email_html"
        defaultValue = {
          stringValue = ""
        }
      },
      {
        key         = "email_text"
        dataType    = "STRING_VALUE"
        displayName = "email_text"
        defaultValue = {
          stringValue = ""
        }
      }
    ]
  }) : ""
}

data "google_project" "current" {
  project_id = var.project_id
}

resource "google_service_account" "cloudbuild" {
  project      = var.project_id
  account_id   = "${local.name_prefix}-cloudbuild"
  display_name = "zkpay Cloud Build deploy SA (Google-2FA approved main rollouts)"
}

resource "google_project_iam_member" "cloudbuild_log_writer" {
  project = var.project_id
  role    = "roles/logging.logWriter"
  member  = "serviceAccount:${google_service_account.cloudbuild.email}"
}

resource "google_artifact_registry_repository_iam_member" "cloudbuild_ar_writer" {
  project    = var.project_id
  location   = var.region
  repository = var.artifact_registry_repository_id
  role       = "roles/artifactregistry.writer"
  member     = "serviceAccount:${google_service_account.cloudbuild.email}"
}

resource "google_project_iam_member" "cloudbuild_run_developer" {
  project = var.project_id
  role    = "roles/run.developer"
  member  = "serviceAccount:${google_service_account.cloudbuild.email}"
}

resource "google_service_account_iam_member" "cloudbuild_act_as_runtime" {
  for_each = toset([
    var.runtime_service_account_emails.api,
    var.runtime_service_account_emails.monitor,
    var.runtime_service_account_emails.sweeper,
    var.runtime_service_account_emails.relay,
    var.runtime_service_account_emails.migrate,
  ])

  service_account_id = "projects/${var.project_id}/serviceAccounts/${each.value}"
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:${google_service_account.cloudbuild.email}"
}

resource "google_cloudbuildv2_repository" "app" {
  project           = var.project_id
  location          = var.region
  name              = local.repo_slug
  parent_connection = "projects/${var.project_id}/locations/${var.region}/connections/${var.github_connection_name}"
  remote_uri        = "https://github.com/${var.github_repository}.git"
}

resource "google_cloudbuild_trigger" "deploy_live" {
  project            = var.project_id
  location           = var.region
  name               = "${local.name_prefix}-deploy-live"
  description        = "Google-2FA-approved inline Cloud Build deploy on main push (D-185)."
  service_account    = google_service_account.cloudbuild.id
  include_build_logs = "INCLUDE_BUILD_LOGS_WITH_STATUS"

  repository_event_config {
    repository = google_cloudbuildv2_repository.app.id

    push {
      branch = "^main$"
    }
  }

  approval_config {
    approval_required = true
  }

  build {
    timeout = "1800s"

    options {
      logging = "CLOUD_LOGGING_ONLY"
    }

    step {
      id   = "build-image"
      name = var.docker_cli_image
      env = [
        "DOCKER_BUILDKIT=1",
        "AR_REPO=${var.artifact_registry_repository}",
        "COMMIT_SHA=$COMMIT_SHA",
        "BUILD_ID=$BUILD_ID",
      ]
      script = file("${path.module}/scripts/build-image.sh")
    }

    step {
      id   = "trivy-scan"
      name = var.trivy_image
      args = [
        "image",
        "--input",
        "/workspace/image.tar",
        "--severity",
        "CRITICAL",
        "--ignore-unfixed",
        "--exit-code",
        "1",
      ]
    }

    step {
      id     = "auth-registry"
      name   = var.gcloud_cli_image
      script = file("${path.module}/scripts/auth-registry.sh")
    }

    step {
      id   = "push-image"
      name = var.docker_cli_image
      env = [
        "REGION=${var.region}",
        "AR_REPO=${var.artifact_registry_repository}",
      ]
      script = file("${path.module}/scripts/push-image.sh")
    }

    step {
      id   = "migrate-rollout-verify"
      name = var.gcloud_cli_image
      env = [
        "PROJECT_ID=${var.project_id}",
        "REGION=${var.region}",
        "AR_REPO=${var.artifact_registry_repository}",
        "API_HOST=${var.api_hostname}",
        "API_SERVICE=${var.api_service_name}",
        "MONITOR_POOL=${var.monitor_worker_pool_name}",
        "SWEEPER_POOL=${var.sweeper_worker_pool_name}",
        "RELAY_POOL=${var.relay_worker_pool_name}",
        "MIGRATE_JOB=${var.migrate_job_name}",
        "CHECK_READINESS_JOB=${var.check_readiness_job_name}",
      ]
      script = file("${path.module}/scripts/rollout-and-verify.sh")
    }
  }

  depends_on = [
    google_project_iam_member.cloudbuild_log_writer,
    google_artifact_registry_repository_iam_member.cloudbuild_ar_writer,
    google_project_iam_member.cloudbuild_run_developer,
    google_service_account_iam_member.cloudbuild_act_as_runtime,
  ]
}

resource "google_pubsub_topic" "cloud_builds" {
  project = var.project_id
  name    = "cloud-builds"
}

resource "google_pubsub_topic_iam_member" "cloudbuild_publisher" {
  project = var.project_id
  topic   = google_pubsub_topic.cloud_builds.name
  role    = "roles/pubsub.publisher"
  member  = "serviceAccount:service-${data.google_project.current.number}@gcp-sa-cloudbuild.iam.gserviceaccount.com"
}

# ---------------------------------------------------------------------------
# Native GCP Application Integration approval email (zero SMTP / zero secrets)
# Sends from noreply-application-integration@google.com on PENDING builds.
# ---------------------------------------------------------------------------

resource "google_integrations_client" "approval_notifier" {
  count = local.approval_emails_enabled ? 1 : 0

  project                    = var.project_id
  location                   = var.region
  create_sample_integrations = false
}

resource "google_service_account" "approval_notifier" {
  count = local.approval_emails_enabled ? 1 : 0

  project      = var.project_id
  account_id   = "${local.name_prefix}-cb-notifier"
  display_name = "zkpay Cloud Build approval email notifier SA (Application Integration)"
}

resource "google_project_iam_member" "approval_notifier_invoker" {
  count = local.approval_emails_enabled ? 1 : 0

  project = var.project_id
  role    = "roles/integrations.integrationInvoker"
  member  = "serviceAccount:${google_service_account.approval_notifier[0].email}"
}

resource "google_project_iam_member" "integrations_pubsub_editor" {
  count = local.approval_emails_enabled ? 1 : 0

  project = var.project_id
  role    = "roles/pubsub.editor"
  member  = "serviceAccount:service-${data.google_project.current.number}@gcp-sa-integrations.iam.gserviceaccount.com"
}

resource "google_service_account_iam_member" "integrations_act_as_notifier" {
  count = local.approval_emails_enabled ? 1 : 0

  service_account_id = google_service_account.approval_notifier[0].name
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:service-${data.google_project.current.number}@gcp-sa-integrations.iam.gserviceaccount.com"
}

resource "google_service_account_iam_member" "pubsub_token_creator" {
  count = local.approval_emails_enabled ? 1 : 0

  service_account_id = google_service_account.approval_notifier[0].name
  role               = "roles/iam.serviceAccountTokenCreator"
  member             = "serviceAccount:service-${data.google_project.current.number}@gcp-sa-pubsub.iam.gserviceaccount.com"
}

resource "terraform_data" "approval_email_integration" {
  count = local.approval_emails_enabled ? 1 : 0

  input = {
    project_id       = var.project_id
    region           = var.region
    integration_name = local.approval_integration_name
    script_path      = "${path.module}/scripts/sync-approval-integration.sh"
  }

  triggers_replace = {
    project_id       = var.project_id
    region           = var.region
    integration_name = local.approval_integration_name
    spec_sha256      = sha256(local.approval_integration_json)
  }

  provisioner "local-exec" {
    command = "bash \"${path.module}/scripts/sync-approval-integration.sh\" apply \"${var.project_id}\" \"${var.region}\" \"${local.approval_integration_name}\""
    environment = {
      SPEC_JSON = local.approval_integration_json
    }
  }

  provisioner "local-exec" {
    when    = destroy
    command = "bash \"${self.input.script_path}\" destroy \"${self.input.project_id}\" \"${self.input.region}\" \"${self.input.integration_name}\""
  }

  depends_on = [
    google_integrations_client.approval_notifier,
    google_pubsub_topic.cloud_builds,
    google_project_iam_member.approval_notifier_invoker,
    google_project_iam_member.integrations_pubsub_editor,
    google_service_account_iam_member.integrations_act_as_notifier,
    google_service_account_iam_member.pubsub_token_creator,
  ]
}
