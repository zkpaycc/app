mock_provider "google" {}
mock_provider "google-beta" {}
mock_provider "cloudflare" {}

variables {
  project_id                   = "test-project"
  region                       = "us-central1"
  environment                  = "live"
  worker_service_account_email = "worker@example.test"
}

run "worker_signs_with_every_operator_key" {
  command = plan
  module {
    source = "../modules/gcp/kms-operator"
  }

  assert {
    condition     = toset(keys(google_kms_crypto_key_iam_member.worker_signer)) == toset(["evm", "solana", "sui"]) && toset(keys(google_kms_crypto_key_iam_member.worker_pubkey_viewer)) == toset(["evm", "solana", "sui"])
    error_message = "The worker needs signer and public key access on the EVM, Solana and Sui keys."
  }
  assert {
    condition = alltrue([
      for binding in values(google_kms_crypto_key_iam_member.worker_signer) :
      binding.role == "roles/cloudkms.signer" && binding.member == "serviceAccount:worker@example.test"
    ])
    error_message = "Signer access must go to the worker service account."
  }
  assert {
    condition = alltrue([
      for binding in values(google_kms_crypto_key_iam_member.worker_pubkey_viewer) :
      binding.role == "roles/cloudkms.publicKeyViewer" && binding.member == "serviceAccount:worker@example.test"
    ])
    error_message = "Public key access must go to the worker service account."
  }
}
