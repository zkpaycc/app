mock_provider "google" {}
mock_provider "google-beta" {}

variables {
  project_id                = "test-project"
  region                    = "us-central1"
  environment               = "live"
  vpc_id                    = "projects/test-project/global/networks/zkpay-vpc"
  psa_connection_id         = "psa"
  memorystore_psc_policy_id = "psc"
  cloudsql_cmek_key_id      = "projects/test-project/locations/us-central1/keyRings/zkpay/cryptoKeys/cloudsql"

  postgres_tier              = "db-g1-small"
  postgres_availability_type = "ZONAL"
  valkey_node_type           = "SHARED_CORE_NANO"
  valkey_replica_count       = 0

  service_account_emails = {
    api     = "api@example.test"
    monitor = "monitor@example.test"
    worker  = "worker@example.test"
    migrate = "migrate@example.test"
  }
}

run "each_provider_auth_variable_gets_one_secret" {
  command = plan
  module {
    source = "../modules/gcp/data"
  }
  variables {
    rpc_config_json = <<-JSON
      {
        "networks": {
          "solana:devnet": [
            { "name": "a", "url": "https://a.example.test", "auth": "SOLANA_GRPC_AUTH" },
            { "name": "b", "url": "https://b.example.test", "auth": "SOLANA_RPC_AUTH" },
            { "name": "public", "url": "https://c.example.test" }
          ],
          "solana:mainnet": [{ "name": "a", "url": "https://d.example.test", "auth": "SOLANA_GRPC_AUTH" }]
        }
      }
    JSON
  }

  assert {
    condition = output.provider_auth_secret_ids == {
      SOLANA_GRPC_AUTH = "zkpay-solana-grpc-auth"
      SOLANA_RPC_AUTH  = "zkpay-solana-rpc-auth"
    }
    error_message = "Every variable a provider names must map to its own secret."
  }
  assert {
    condition = toset([
      for binding in google_secret_manager_secret_iam_member.accessors : binding.member if binding.secret_id == "zkpay-solana-grpc-auth"
    ]) == toset(["serviceAccount:api@example.test", "serviceAccount:monitor@example.test", "serviceAccount:worker@example.test"])
    error_message = "The api, monitor and worker must be able to read a provider key, and migrate must not."
  }
}

run "public_providers_need_no_secret" {
  command = plan
  module {
    source = "../modules/gcp/data"
  }
  variables {
    rpc_config_json = "{\"networks\":{\"sui:testnet\":[{\"name\":\"public\",\"url\":\"https://a.example.test\"}]}}"
  }

  assert {
    condition     = length(output.provider_auth_secret_ids) == 0 && length(google_secret_manager_secret.secrets) == 5
    error_message = "Only the five core secrets may exist."
  }
}

run "valkey_is_known_by_the_name_that_its_metrics_carry" {
  command = plan
  module {
    source = "../modules/gcp/data"
  }
  variables {
    rpc_config_json = "{\"networks\":{}}"
  }

  assert {
    condition     = output.valkey_instance_id == "zkpay-valkey"
    error_message = "An alert that filters on the full resource name matches no metric and never fires."
  }
}

run "auth_cannot_name_another_secret" {
  command = plan
  module {
    source = "../modules/gcp/data"
  }
  variables {
    rpc_config_json = "{\"networks\":{\"sui:testnet\":[{\"name\":\"a\",\"url\":\"https://a.example.test\",\"auth\":\"JWT_SECRET\"}]}}"
  }

  expect_failures = [var.rpc_config_json]
}
