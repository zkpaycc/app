locals {
  name_prefix = "zkpay"
}

resource "google_monitoring_notification_channel" "pager" {
  project      = var.project_id
  display_name = "${local.name_prefix} On-Call Pager"
  type         = "email"
  labels = {
    email_address = var.pager_email
  }
}

resource "google_monitoring_notification_channel" "team" {
  project      = var.project_id
  display_name = "${local.name_prefix} Team Channel"
  type         = "email"
  labels = {
    email_address = var.team_email
  }
}

resource "google_monitoring_uptime_check_config" "api_readyz" {
  project      = var.project_id
  display_name = "${local.name_prefix} API /readyz"
  timeout      = "10s"
  period       = "60s"

  http_check {
    path         = "/readyz"
    port         = 443
    use_ssl      = true
    validate_ssl = true
  }

  monitored_resource {
    type = "uptime_url"
    labels = {
      project_id = var.project_id
      host       = var.api_hostname
    }
  }
}

resource "google_monitoring_uptime_check_config" "pay_home" {
  project      = var.project_id
  display_name = "${local.name_prefix} Hosted Checkout"
  timeout      = "10s"
  period       = "60s"

  http_check {
    path         = "/"
    port         = 443
    use_ssl      = true
    validate_ssl = true
  }

  monitored_resource {
    type = "uptime_url"
    labels = {
      project_id = var.project_id
      host       = var.pay_hostname
    }
  }
}

resource "google_monitoring_alert_policy" "api_down" {
  project               = var.project_id
  display_name          = "[${var.environment}] [page] API /readyz uptime check failing"
  combiner              = "OR"
  notification_channels = [google_monitoring_notification_channel.pager.id]

  conditions {
    display_name = "API /readyz failing from >= 2 probes for 5 minutes"
    condition_threshold {
      filter          = "metric.type=\"monitoring.googleapis.com/uptime_check/check_passed\" AND resource.type=\"uptime_url\" AND metric.labels.check_id=\"${google_monitoring_uptime_check_config.api_readyz.uptime_check_id}\""
      comparison      = "COMPARISON_GT"
      threshold_value = 1
      duration        = "300s"
      aggregations {
        alignment_period     = "60s"
        per_series_aligner   = "ALIGN_NEXT_OLDER"
        cross_series_reducer = "REDUCE_COUNT_FALSE"
        group_by_fields      = ["resource.label.host"]
      }
    }
  }

  documentation {
    mime_type = "text/markdown"
    content   = "Runbook: ${var.runbook_base_url}/api-outage.md\n\nAPI `/readyz` has failed across multiple external probes for 5 minutes."
  }
}

resource "google_monitoring_alert_policy" "worker_pool_down" {
  project               = var.project_id
  display_name          = "[${var.environment}] [page] Cloud Run worker pool not running"
  combiner              = "OR"
  notification_channels = [google_monitoring_notification_channel.pager.id]

  conditions {
    display_name = "monitor or worker pool averages under half an instance for 5 minutes"
    condition_threshold {
      filter                  = "metric.type=\"run.googleapis.com/container/instance_count\" AND resource.type=\"cloud_run_worker_pool\" AND metric.labels.state=\"active\" AND resource.labels.worker_pool_name=one_of(\"${var.monitor_worker_pool_name}\", \"${var.worker_pool_name}\")"
      comparison              = "COMPARISON_LT"
      threshold_value         = 0.5
      duration                = "300s"
      evaluation_missing_data = "EVALUATION_MISSING_DATA_ACTIVE"
      aggregations {
        alignment_period     = "300s"
        per_series_aligner   = "ALIGN_MEAN"
        cross_series_reducer = "REDUCE_SUM"
        group_by_fields      = ["resource.label.worker_pool_name"]
      }
    }
  }

  documentation {
    mime_type = "text/markdown"
    content   = "Runbook: ${var.runbook_base_url}/worker-outage.md\n\nA worker pool is stopped or keeps failing to start. Without `worker`, sweeps, webhooks and live updates wait; without `monitor`, payment detection waits."
  }
}

resource "google_monitoring_alert_policy" "postgres_high_cpu" {
  project               = var.project_id
  display_name          = "[${var.environment}] [page] Cloud SQL PostgreSQL CPU > 85%"
  combiner              = "OR"
  notification_channels = [google_monitoring_notification_channel.pager.id]

  conditions {
    display_name = "PostgreSQL CPU utilization > 85% for 5 minutes"
    condition_threshold {
      filter          = "metric.type=\"cloudsql.googleapis.com/database/cpu/utilization\" AND resource.type=\"cloudsql_database\" AND resource.labels.database_id=\"${var.project_id}:${var.postgres_instance_name}\""
      comparison      = "COMPARISON_GT"
      threshold_value = 0.85
      duration        = "300s"
      aggregations {
        alignment_period   = "60s"
        per_series_aligner = "ALIGN_MEAN"
      }
    }
  }

  documentation {
    mime_type = "text/markdown"
    content   = "Runbook: ${var.runbook_base_url}/datastores-and-relay.md#1-cloud-sql-postgresql-failure--point-in-time-restore\n\nCloud SQL PostgreSQL 18 CPU utilization exceeded 85% for 5 minutes."
  }
}

resource "google_monitoring_alert_policy" "postgres_high_disk" {
  project               = var.project_id
  display_name          = "[${var.environment}] [page] Cloud SQL PostgreSQL disk utilization > 85%"
  combiner              = "OR"
  notification_channels = [google_monitoring_notification_channel.pager.id]

  conditions {
    display_name = "PostgreSQL disk utilization > 85% for 5 minutes"
    condition_threshold {
      filter          = "metric.type=\"cloudsql.googleapis.com/database/disk/utilization\" AND resource.type=\"cloudsql_database\" AND resource.labels.database_id=\"${var.project_id}:${var.postgres_instance_name}\""
      comparison      = "COMPARISON_GT"
      threshold_value = 0.85
      duration        = "300s"
      aggregations {
        alignment_period   = "60s"
        per_series_aligner = "ALIGN_MEAN"
      }
    }
  }

  documentation {
    mime_type = "text/markdown"
    content   = "Runbook: ${var.runbook_base_url}/datastores-and-relay.md#1-cloud-sql-postgresql-failure--point-in-time-restore\n\nCloud SQL PostgreSQL 18 disk utilization exceeded 85%."
  }
}

resource "google_monitoring_alert_policy" "valkey_high_memory" {
  project               = var.project_id
  display_name          = "[${var.environment}] [page] Managed Valkey memory > 70% (noeviction OOM risk)"
  combiner              = "OR"
  notification_channels = [google_monitoring_notification_channel.pager.id]

  conditions {
    display_name = "Valkey memory utilization > 70% for 5 minutes"
    condition_threshold {
      filter          = "metric.type=\"memorystore.googleapis.com/instance/memory/maximum_utilization\" AND resource.type=\"memorystore.googleapis.com/Instance\" AND resource.labels.instance_id=\"${var.valkey_instance_id}\""
      comparison      = "COMPARISON_GT"
      threshold_value = 0.70
      duration        = "300s"
      aggregations {
        alignment_period   = "60s"
        per_series_aligner = "ALIGN_MEAN"
      }
    }
  }

  documentation {
    mime_type = "text/markdown"
    content   = "Runbook: ${var.runbook_base_url}/datastores-and-relay.md#2-valkey-loss\n\nValkey runs with `maxmemory-policy noeviction`. Memory > 70% requires checking edge IP rate limits and BullMQ backlog immediately."
  }
}

resource "google_monitoring_alert_policy" "kms_errors" {
  project               = var.project_id
  display_name          = "[${var.environment}] [page] Cloud KMS refuses our services"
  combiner              = "OR"
  notification_channels = [google_monitoring_notification_channel.pager.id]

  conditions {
    display_name = "More than 5 failed Cloud KMS requests of our service accounts in 5 minutes"
    condition_threshold {
      filter          = "metric.type=\"serviceruntime.googleapis.com/api/request_count\" AND resource.type=\"consumed_api\" AND resource.labels.service=\"cloudkms.googleapis.com\" AND resource.labels.credential_id=starts_with(\"serviceaccount:\") AND metric.labels.response_code_class!=\"2xx\""
      comparison      = "COMPARISON_GT"
      threshold_value = 5
      duration        = "0s"
      aggregations {
        alignment_period     = "300s"
        per_series_aligner   = "ALIGN_DELTA"
        cross_series_reducer = "REDUCE_SUM"
      }
    }
  }

  documentation {
    mime_type = "text/markdown"
    content   = "Runbook: ${var.runbook_base_url}/sweeper-and-signing.md#1-stuck-sweeps\n\nWithout signatures, sweeps and webhooks wait. Causes are a used up quota (`hsm_usage`, 4,500 tokens per signature), a lost role or a disabled key."
  }
}

resource "google_monitoring_alert_policy" "postgres_high_connections" {
  project               = var.project_id
  display_name          = "[${var.environment}] [page] Cloud SQL PostgreSQL active connections high"
  combiner              = "OR"
  notification_channels = [google_monitoring_notification_channel.pager.id]

  conditions {
    display_name = "PostgreSQL backend connections > ${var.postgres_max_connections_alert_threshold} for 5 minutes"
    condition_threshold {
      filter          = "metric.type=\"cloudsql.googleapis.com/database/postgresql/num_backends\" AND resource.type=\"cloudsql_database\" AND resource.labels.database_id=\"${var.project_id}:${var.postgres_instance_name}\""
      comparison      = "COMPARISON_GT"
      threshold_value = var.postgres_max_connections_alert_threshold
      duration        = "300s"
      aggregations {
        alignment_period   = "60s"
        per_series_aligner = "ALIGN_MEAN"
      }
    }
  }

  documentation {
    mime_type = "text/markdown"
    content   = "Runbook: ${var.runbook_base_url}/datastores-and-relay.md#1-cloud-sql-postgresql-failure--point-in-time-restore\n\nCloud SQL PostgreSQL 18 active backend connections exceeded ${var.postgres_max_connections_alert_threshold}."
  }
}

resource "google_monitoring_alert_policy" "postgres_deadlocks" {
  project               = var.project_id
  display_name          = "[${var.environment}] [ticket] Cloud SQL PostgreSQL deadlocks detected"
  combiner              = "OR"
  notification_channels = [google_monitoring_notification_channel.team.id]

  conditions {
    display_name = "PostgreSQL deadlock_count > 0 in 5 minutes"
    condition_threshold {
      filter          = "metric.type=\"cloudsql.googleapis.com/database/postgresql/deadlock_count\" AND resource.type=\"cloudsql_database\" AND resource.labels.database_id=\"${var.project_id}:${var.postgres_instance_name}\""
      comparison      = "COMPARISON_GT"
      threshold_value = 0
      duration        = "0s"
      aggregations {
        alignment_period   = "300s"
        per_series_aligner = "ALIGN_DELTA"
      }
    }
  }

  documentation {
    mime_type = "text/markdown"
    content   = "Runbook: ${var.runbook_base_url}/datastores-and-relay.md#1-cloud-sql-postgresql-failure--point-in-time-restore\n\nCloud SQL PostgreSQL 18 recorded transaction deadlocks (`log_lock_waits = on`)."
  }
}

resource "google_monitoring_alert_policy" "valkey_evictions" {
  project               = var.project_id
  display_name          = "[${var.environment}] [page] Managed Valkey key evictions detected (noeviction violation)"
  combiner              = "OR"
  notification_channels = [google_monitoring_notification_channel.pager.id]

  conditions {
    display_name = "Valkey total_evicted_keys_count > 0 in 1 minute"
    condition_threshold {
      filter          = "metric.type=\"memorystore.googleapis.com/instance/stats/total_evicted_keys_count\" AND resource.type=\"memorystore.googleapis.com/Instance\" AND resource.labels.instance_id=\"${var.valkey_instance_id}\""
      comparison      = "COMPARISON_GT"
      threshold_value = 0
      duration        = "0s"
      aggregations {
        alignment_period   = "60s"
        per_series_aligner = "ALIGN_SUM"
      }
    }
  }

  documentation {
    mime_type = "text/markdown"
    content   = "Runbook: ${var.runbook_base_url}/datastores-and-relay.md#2-valkey-loss\n\nManaged Valkey evicted keys despite `maxmemory-policy noeviction`; BullMQ 6 jobs can be dropped silently."
  }
}

resource "google_monitoring_alert_policy" "valkey_replication_lag" {
  count = var.valkey_has_replicas ? 1 : 0

  project               = var.project_id
  display_name          = "[${var.environment}] [page] Managed Valkey replication offset lag > 64 MiB"
  combiner              = "OR"
  notification_channels = [google_monitoring_notification_channel.pager.id]

  conditions {
    display_name = "Valkey maximum_offset_diff > 64 MiB for 5 minutes"
    condition_threshold {
      filter          = "metric.type=\"memorystore.googleapis.com/instance/replication/maximum_offset_diff\" AND resource.type=\"memorystore.googleapis.com/Instance\" AND resource.labels.instance_id=\"${var.valkey_instance_id}\""
      comparison      = "COMPARISON_GT"
      threshold_value = 67108864
      duration        = "300s"
      aggregations {
        alignment_period   = "60s"
        per_series_aligner = "ALIGN_MEAN"
      }
    }
  }

  documentation {
    mime_type = "text/markdown"
    content   = "Runbook: ${var.runbook_base_url}/datastores-and-relay.md#2-valkey-loss\n\nManaged Valkey replica offset lag exceeded 64 MiB for 5 minutes, risking full resyncs and failover data loss."
  }
}

resource "google_monitoring_alert_policy" "fees_collected" {
  project               = var.project_id
  display_name          = "[${var.environment}] [page] Fees collected on Sui"
  combiner              = "OR"
  notification_channels = [google_monitoring_notification_channel.pager.id]

  conditions {
    display_name = "The monitor read a collection of the fees"
    condition_matched_log {
      filter = "resource.type=\"cloud_run_worker_pool\" AND resource.labels.worker_pool_name=\"${var.monitor_worker_pool_name}\" AND jsonPayload.message=\"monitor_fees_collected\""
      label_extractors = {
        for field in ["network", "collected_by", "tx_hash"] : field => "EXTRACT(jsonPayload.${field})"
      }
    }
  }

  alert_strategy {
    notification_rate_limit {
      period = "300s"
    }
  }

  documentation {
    mime_type = "text/markdown"
    content   = "Runbook: ${var.runbook_base_url}/scheme-rotation.md#fees-collected-on-sui\n\n`$${log.extracted_label.collected_by}` collected fees on $${log.extracted_label.network}, in transaction `$${log.extracted_label.tx_hash}`. The log lines `monitor_fees_collected` have the coins and amounts. Nothing can revoke a `FeeCollectorCap`, so follow the runbook if nobody planned this. Payouts to merchants go on."
  }
}

resource "google_monitoring_alert_policy" "payment_disputed" {
  project               = var.project_id
  display_name          = "[${var.environment}] [page] RPC providers disagree about a payment"
  combiner              = "OR"
  notification_channels = [google_monitoring_notification_channel.pager.id]

  conditions {
    display_name = "The RPC providers disagree about a payment"
    condition_matched_log {
      filter = "resource.type=\"cloud_run_worker_pool\" AND resource.labels.worker_pool_name=\"${var.monitor_worker_pool_name}\" AND jsonPayload.message=\"monitor_payment_disputed\""
      label_extractors = {
        for field in ["network", "tx_hash"] : field => "EXTRACT(jsonPayload.${field})"
      }
    }
  }

  alert_strategy {
    notification_rate_limit {
      period = "3600s"
    }
  }

  documentation {
    mime_type = "text/markdown"
    content   = "Runbook: ${var.runbook_base_url}/rpc-outage-and-reorg.md#4-providers-disagree-about-a-payment\n\nThe RPC providers of $${log.extracted_label.network} disagree about transaction `$${log.extracted_label.tx_hash}`. The payment stays unconfirmed while they do, or was given up if it was never recorded, and the merchant gets no webhook about it. Either a provider made the payment up, or the one that denies it is wrong."
  }
}
