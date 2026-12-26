mock_provider "google" {}
mock_provider "google-beta" {}
mock_provider "cloudflare" {}

variables {
  project_id              = "test-project"
  region                  = "us-central1"
  environment             = "live"
  vpc_name                = "zkpay-vpc"
  cloudrun_subnet_name    = "zkpay-cloudrun"
  worker_network_tag      = "restricted"
  bootstrap_app_image_tag = "v2.0.0-test"
  pay_origin              = "https://pay.example.test"
  jwt_issuer              = "https://api.example.test"
  cors_allowed_origins    = "https://pay.example.test"

  realtime_publish_base_url = "https://rt.example.test"

  service_account_emails = {
    api     = "api@example.test"
    monitor = "monitor@example.test"
    worker  = "worker@example.test"
    migrate = "migrate@example.test"
  }

  secret_ids = {
    database-url-app     = "secret-db-app"
    database-url-migrate = "secret-db-migrate"
    redis-url            = "secret-redis"
    jwt-secret           = "secret-jwt"
    ip-hash-pepper       = "secret-pepper"
  }

  provider_auth_secret_ids = {
    SOLANA_GRPC_AUTH = "secret-solana-grpc"
  }

  rpc_config_json = "{\"networks\":{\"eip155:97\":[{\"name\":\"a\",\"url\":\"https://a.example.test\"}]}}"

  sweeper_daily_gas_caps = { "eip155:97" = "100" }

  kms_key_version_names = {
    evm    = "evm/cryptoKeyVersions/1"
    sui    = "sui/cryptoKeyVersions/1"
    solana = "solana/cryptoKeyVersions/1"
  }
}

run "worker_runs_sweeper_and_relay_in_one_process" {
  command = plan
  module {
    source = "../modules/gcp/compute"
  }

  assert {
    condition     = google_cloud_run_v2_worker_pool.worker.name == "zkpay-worker"
    error_message = "The combined pool must be named zkpay-worker."
  }
  assert {
    condition     = tolist(google_cloud_run_v2_worker_pool.worker.template[0].containers[0].args) == tolist(["sweeper", "relay"])
    error_message = "The worker must start the sweeper and relay roles together."
  }
}

run "one_worker_runs_all_the_time" {
  command = plan
  module {
    source = "../modules/gcp/compute"
  }

  assert {
    condition     = google_cloud_run_v2_worker_pool.worker.scaling[0].scaling_mode == "MANUAL" && google_cloud_run_v2_worker_pool.worker.scaling[0].manual_instance_count == 1
    error_message = "The worker must be pinned to exactly one instance."
  }
}

run "worker_uses_its_own_identity_and_firewall_tag" {
  command = plan
  module {
    source = "../modules/gcp/compute"
  }

  assert {
    condition     = google_cloud_run_v2_worker_pool.worker.template[0].service_account == "worker@example.test"
    error_message = "The worker must run as the worker service account."
  }
  assert {
    condition     = tolist(google_cloud_run_v2_worker_pool.worker.template[0].vpc_access[0].network_interfaces[0].tags) == tolist(["restricted"])
    error_message = "The worker must carry the tag the egress firewall targets."
  }
}

run "worker_gets_the_settings_of_both_roles" {
  command = plan
  module {
    source = "../modules/gcp/compute"
  }

  assert {
    condition = {
      for env in google_cloud_run_v2_worker_pool.worker.template[0].containers[0].env : env.name => env.value if length(env.value_source) == 0
      } == {
      NODE_ENV                        = "production"
      PROBE_PORT                      = "8081"
      RPC_CONFIG_JSON                 = "{\"networks\":{\"eip155:97\":[{\"name\":\"a\",\"url\":\"https://a.example.test\"}]}}"
      SIGNER_BACKEND                  = "kms"
      SWEEPER_DAILY_GAS_FEE_CAPS_JSON = "{\"eip155:97\":\"100\"}"
      KMS_EVM_KEY_NAME                = "evm/cryptoKeyVersions/1"
      KMS_SUI_KEY_NAME                = "sui/cryptoKeyVersions/1"
      KMS_SOLANA_KEY_NAME             = "solana/cryptoKeyVersions/1"
      KMS_WEBHOOK_KEY_NAMES           = "evm/cryptoKeyVersions/1"
      REALTIME_PUSH_URL               = "https://rt.example.test"
      REALTIME_PUSH_AUTH_MODE         = "gcp_oidc"
      REDIS_TLS_CA_CERT               = ""
    }
    error_message = "The worker must receive every sweeper and relay setting."
  }
}

run "worker_mounts_its_secrets_and_the_provider_keys" {
  command = plan
  module {
    source = "../modules/gcp/compute"
  }

  assert {
    condition = {
      for env in google_cloud_run_v2_worker_pool.worker.template[0].containers[0].env : env.name => env.value_source[0].secret_key_ref[0].secret if length(env.value_source) > 0
      } == {
      DATABASE_URL     = "secret-db-app"
      REDIS_URL        = "secret-redis"
      SOLANA_GRPC_AUTH = "secret-solana-grpc"
    }
    error_message = "The worker must mount its required secrets and every provider key."
  }
}

run "every_workload_that_calls_providers_gets_the_list_and_the_keys" {
  command = plan
  module {
    source = "../modules/gcp/compute"
  }

  assert {
    condition = alltrue([
      for template in [
        google_cloud_run_v2_service.api.template[0],
        google_cloud_run_v2_worker_pool.monitor.template[0],
        google_cloud_run_v2_worker_pool.worker.template[0],
      ] : length(setsubtract(["RPC_CONFIG_JSON", "SOLANA_GRPC_AUTH"], template.containers[0].env[*].name)) == 0
    ])
    error_message = "The api, monitor and worker need the provider list and every key it names."
  }
}

run "jobs_get_no_provider_keys" {
  command = plan
  module {
    source = "../modules/gcp/compute"
  }

  assert {
    condition = alltrue([
      for job in [google_cloud_run_v2_job.migrate, google_cloud_run_v2_job.check_readiness] :
      !contains(job.template[0].template[0].containers[0].env[*].name, "SOLANA_GRPC_AUTH")
    ])
    error_message = "Only workloads that call RPC providers may read provider keys."
  }
}

run "a_network_without_providers_fails_the_plan" {
  command = plan
  module {
    source = "../modules/gcp/compute"
  }
  variables {
    rpc_config_json = "{\"networks\":{\"eip155:97\":[]}}"
  }

  expect_failures = [var.rpc_config_json]
}

run "a_list_without_a_network_fails_the_plan" {
  command = plan
  module {
    source = "../modules/gcp/compute"
  }
  variables {
    rpc_config_json = "{\"networks\":{}}"
  }

  expect_failures = [var.rpc_config_json]
}

run "a_network_without_a_daily_gas_cap_fails_the_plan" {
  command = plan
  module {
    source = "../modules/gcp/compute"
  }
  variables {
    sweeper_daily_gas_caps = { "sui:testnet" = "100" }
  }

  expect_failures = [var.sweeper_daily_gas_caps]
}

run "a_daily_gas_cap_that_is_no_amount_fails_the_plan" {
  command = plan
  module {
    source = "../modules/gcp/compute"
  }
  variables {
    sweeper_daily_gas_caps = { "eip155:97" = "0.1" }
  }

  expect_failures = [var.sweeper_daily_gas_caps]
}

run "only_private_destinations_enter_the_vpc" {
  command = plan
  module {
    source = "../modules/gcp/compute"
  }

  assert {
    condition = alltrue([
      for template in [
        google_cloud_run_v2_service.api.template[0],
        google_cloud_run_v2_worker_pool.monitor.template[0],
        google_cloud_run_v2_worker_pool.worker.template[0],
      ] : template.vpc_access[0].egress == "PRIVATE_RANGES_ONLY"
    ])
    error_message = "Without Cloud NAT, a workload that sends all traffic to the VPC has no internet access."
  }
}

run "api_bills_per_request_with_a_warm_instance" {
  command = plan
  module {
    source = "../modules/gcp/compute"
  }

  assert {
    condition     = google_cloud_run_v2_service.api.template[0].containers[0].resources[0].cpu_idle
    error_message = "The api must use request-based billing."
  }
  assert {
    condition     = google_cloud_run_v2_service.api.template[0].scaling[0].min_instance_count == 1
    error_message = "The api must keep one warm instance."
  }
}

run "api_has_fifteen_minutes_to_write_a_file" {
  command = plan
  module {
    source = "../modules/gcp/compute"
  }

  assert {
    condition     = google_cloud_run_v2_service.api.template[0].timeout == "900s"
    error_message = "Cloud Run cuts an answer off at the timeout, and the API document promises 15 minutes for a file."
  }
}

run "api_instance_cap_covers_all_revisions" {
  command = plan
  module {
    source = "../modules/gcp/compute"
  }
  variables {
    api_max_instances = 7
  }

  assert {
    condition     = google_cloud_run_v2_service.api.scaling[0].max_instance_count == 7
    error_message = "The cap must apply to the whole service, not only to each revision."
  }
}
