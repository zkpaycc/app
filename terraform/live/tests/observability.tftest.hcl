mock_provider "google" {}

variables {
  project_id               = "test-project"
  environment              = "live"
  api_hostname             = "api.example.test"
  pay_hostname             = "pay.example.test"
  postgres_instance_name   = "test-postgres"
  valkey_instance_id       = "test-valkey"
  monitor_worker_pool_name = "test-monitor"
  worker_pool_name         = "test-worker"
  pager_email              = "pager@example.test"
  team_email               = "team@example.test"
}

run "a_stopped_worker_pool_pages" {
  command = plan
  module {
    source = "../modules/gcp/observability"
  }

  assert {
    condition     = strcontains(google_monitoring_alert_policy.worker_pool_down.conditions[0].condition_threshold[0].filter, "resource.labels.worker_pool_name=one_of(\"test-monitor\", \"test-worker\")")
    error_message = "One condition must watch both the monitor and worker pools."
  }
  assert {
    condition     = google_monitoring_alert_policy.worker_pool_down.conditions[0].condition_threshold[0].aggregations[0].group_by_fields == tolist(["resource.label.worker_pool_name"])
    error_message = "Each pool must be judged on its own, across its revisions."
  }
  assert {
    condition     = google_monitoring_alert_policy.worker_pool_down.conditions[0].condition_threshold[0].evaluation_missing_data == "EVALUATION_MISSING_DATA_ACTIVE"
    error_message = "A stopped pool reports nothing after a few minutes, which must count as down."
  }
  assert {
    condition     = strcontains(google_monitoring_alert_policy.worker_pool_down.documentation[0].content, "/worker-outage.md")
    error_message = "The page must link its runbook."
  }
}

run "a_few_failed_signatures_page" {
  command = plan
  module {
    source = "../modules/gcp/observability"
  }

  assert {
    condition = one([
      for condition in google_monitoring_alert_policy.kms_errors.conditions[0].condition_threshold : [
        condition.threshold_value,
        condition.duration,
        condition.aggregations[0].alignment_period,
        condition.aggregations[0].per_series_aligner,
        condition.aggregations[0].cross_series_reducer,
      ]
    ]) == [5, "0s", "300s", "ALIGN_DELTA", "REDUCE_SUM"]
    error_message = "It must count failures over minutes. The relay pauses after each one, so they never come at several a second."
  }
}

run "a_collection_of_fees_pages" {
  command = plan
  module {
    source = "../modules/gcp/observability"
  }

  assert {
    condition     = strcontains(google_monitoring_alert_policy.fees_collected.conditions[0].condition_matched_log[0].filter, "resource.labels.worker_pool_name=\"test-monitor\" AND jsonPayload.message=\"monitor_fees_collected\"")
    error_message = "It must match the line that `monitor` logs for a collection."
  }
  assert {
    condition     = sort(keys(google_monitoring_alert_policy.fees_collected.conditions[0].condition_matched_log[0].label_extractors)) == tolist(["collected_by", "network", "tx_hash"])
    error_message = "Each transaction must raise one alert, and Google opens only two a minute, so a label may not differ between the coins of one transaction."
  }
  assert {
    condition     = strcontains(google_monitoring_alert_policy.fees_collected.documentation[0].content, "/scheme-rotation.md#fees-collected-on-sui")
    error_message = "The page must link its runbook."
  }
}

run "a_disputed_payment_pages" {
  command = plan
  module {
    source = "../modules/gcp/observability"
  }

  assert {
    condition     = strcontains(google_monitoring_alert_policy.payment_disputed.conditions[0].condition_matched_log[0].filter, "resource.labels.worker_pool_name=\"test-monitor\" AND jsonPayload.message=\"monitor_payment_disputed\"")
    error_message = "It must match the line that `monitor` logs while the providers disagree."
  }
  assert {
    condition     = sort(keys(google_monitoring_alert_policy.payment_disputed.conditions[0].condition_matched_log[0].label_extractors)) == tolist(["network", "tx_hash"])
    error_message = "The line comes every few seconds, so a label may not differ between those of one transaction."
  }
  assert {
    condition     = strcontains(google_monitoring_alert_policy.payment_disputed.documentation[0].content, "/rpc-outage-and-reorg.md#4-providers-disagree-about-a-payment")
    error_message = "The page must link its runbook."
  }
}

run "valkey_alerts_link_the_valkey_runbook" {
  command = plan
  module {
    source = "../modules/gcp/observability"
  }
  variables {
    valkey_has_replicas = true
  }

  assert {
    condition = alltrue([
      strcontains(google_monitoring_alert_policy.valkey_high_memory.documentation[0].content, "/datastores-and-relay.md#2-valkey-loss"),
      strcontains(google_monitoring_alert_policy.valkey_evictions.documentation[0].content, "/datastores-and-relay.md#2-valkey-loss"),
      strcontains(google_monitoring_alert_policy.valkey_replication_lag[0].documentation[0].content, "/datastores-and-relay.md#2-valkey-loss"),
    ])
    error_message = "Every Valkey alert must link to #2-valkey-loss in datastores-and-relay.md."
  }
}
