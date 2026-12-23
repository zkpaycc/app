# =============================================================================
# Unified Live Root Stack on zkpay.cc (GCP + Cloudflare, D-178, D-181, D-182)
#
# One stack serves both testnets and mainnets (Phase 1: 5 launch testnets with
# NETWORK_ENV=testnet; Phase 2: mainnets + testnets together with NETWORK_ENV=all).
# =============================================================================

locals {
  environment = "live"

  labels = {
    project     = "zkpay"
    environment = local.environment
    managed_by  = "terraform"
  }

  api_hostname       = "api.${var.root_domain}"
  pay_hostname       = "pay.${var.root_domain}"
  dashboard_hostname = "app.${var.root_domain}"
  realtime_hostname  = "rt.${var.root_domain}"

  sa_emails = {
    api         = google_service_account.runtime["api"].email
    monitor     = google_service_account.runtime["monitor"].email
    sweeper     = google_service_account.runtime["sweeper"].email
    relay       = google_service_account.runtime["relay"].email
    migrate     = google_service_account.runtime["migrate"].email
    smokescreen = google_service_account.runtime["smokescreen"].email
  }
}

# 1. GCP VPC, Subnets, Cloud NAT, PSA, Valkey PSC Policy & Global Static API IP
module "gcp_network" {
  source = "../modules/gcp/network"

  project_id  = var.project_id
  region      = var.region
  environment = local.environment

  depends_on = [google_project_service.apis]
}

# 2. Cloud-Agnostic Cloudflare Edge (DNS, Zone TLS, WAF Rate Limits, Pages, Workers DO)
module "cloudflare_edge" {
  source = "../modules/cloudflare-edge"

  environment             = local.environment
  cloudflare_account_id   = var.cloudflare_account_id
  cloudflare_zone_id      = var.cloudflare_zone_id
  cloudflare_plan         = var.cloudflare_plan
  root_domain             = var.root_domain
  api_hostname            = local.api_hostname
  pay_hostname            = local.pay_hostname
  dashboard_hostname      = local.dashboard_hostname
  realtime_hostname       = local.realtime_hostname
  pos_hostname            = var.pos_hostname
  manage_apex_homepage    = var.manage_apex_homepage
  manage_zone_settings    = true
  manage_edge_rate_limits = true
  api_origin_ip           = module.gcp_network.api_origin_ip
  realtime_worker_service = "zkpay-realtime"
  pages_project_prefix    = "zkpay"
  aop_client_cert_pem     = var.aop_client_cert_pem
  aop_client_key_pem      = var.aop_client_key_pem
}

# 3. Cloud KMS Operator Keys (secp256k1 HSM for EVM+Sui, Ed25519 software for Solana)
module "gcp_kms" {
  source = "../modules/gcp/kms-operator"

  project_id                    = var.project_id
  region                        = var.region
  environment                   = local.environment
  sweeper_service_account_email = local.sa_emails.sweeper
  relay_service_account_email   = local.sa_emails.relay
  labels                        = local.labels

  depends_on = [google_project_service.apis]
}

# 4. Data Stores: Cloud SQL PostgreSQL 18 + Memorystore Valkey 9.1 (noeviction) + Secret Manager
module "gcp_data" {
  source = "../modules/gcp/data"

  project_id                   = var.project_id
  region                       = var.region
  environment                  = local.environment
  vpc_id                       = module.gcp_network.vpc_id
  psa_connection_id            = module.gcp_network.psa_connection_id
  memorystore_psc_policy_id    = module.gcp_network.memorystore_psc_policy_id
  cloudsql_cmek_key_id         = module.gcp_kms.cloudsql_cmek_key_id
  postgres_tier                = var.postgres_tier
  postgres_availability_type   = var.postgres_availability_type
  postgres_deletion_protection = var.deletion_protection
  valkey_node_type             = var.valkey_node_type
  valkey_replica_count         = var.valkey_replica_count
  valkey_deletion_protection   = var.deletion_protection
  service_account_emails = {
    api     = local.sa_emails.api
    monitor = local.sa_emails.monitor
    sweeper = local.sa_emails.sweeper
    relay   = local.sa_emails.relay
    migrate = local.sa_emails.migrate
  }
  optional_secrets = var.optional_secrets
  labels           = local.labels
}

# 5. Backend Compute: Artifact Registry + 4 Cloud Run Roles + Jobs + Smokescreen
module "gcp_compute" {
  source = "../modules/gcp/compute"

  project_id              = var.project_id
  region                  = var.region
  environment             = local.environment
  vpc_name                = module.gcp_network.vpc_name
  cloudrun_subnet_name    = module.gcp_network.cloudrun_subnet_name
  smokescreen_subnet_id   = module.gcp_network.smokescreen_subnet_id
  smokescreen_target_size = var.smokescreen_target_size
  deletion_protection     = var.deletion_protection
  bootstrap_app_image_tag = var.bootstrap_app_image_tag
  service_account_emails  = local.sa_emails
  secret_ids              = module.gcp_data.secret_ids
  kms_key_version_names = {
    evm    = module.gcp_kms.evm_operator_key_version_name
    sui    = module.gcp_kms.sui_operator_key_version_name
    solana = module.gcp_kms.solana_operator_key_version_name
  }
  kms_webhook_key_names     = var.kms_webhook_key_names
  network_env               = var.network_env
  valkey_server_ca_pem      = module.gcp_data.valkey_server_ca_pem
  enabled_networks          = var.enabled_networks
  issuance_closed_networks  = var.issuance_closed_networks
  pay_origin                = "https://${local.pay_hostname}"
  jwt_issuer                = "https://${local.api_hostname}"
  cors_allowed_origins      = "https://${local.pay_hostname},https://${local.dashboard_hostname}"
  realtime_publish_base_url = "https://${local.realtime_hostname}"
  api_min_instances         = var.api_min_instances
  api_max_instances         = var.api_max_instances
  worker_instance_counts = {
    monitor = 1
    sweeper = 1
    relay   = 1
  }
  labels = local.labels

  depends_on = [google_project_service.apis]
}

# 6. GCP External ALB + Cloud Armor (strict Cloudflare CIDRs) + ALB mTLS + Cert Manager
module "gcp_edge" {
  source = "../modules/gcp/edge"

  project_id                   = var.project_id
  region                       = var.region
  environment                  = local.environment
  api_hostname                 = local.api_hostname
  api_service_name             = module.gcp_compute.api_service_name
  api_origin_address_self_link = module.gcp_network.api_origin_address_self_link
  vpc_id                       = module.gcp_network.vpc_id
  cloudflare_ipv4_cidrs        = module.cloudflare_edge.cloudflare_ipv4_cidrs
  cloudflare_ipv6_cidrs        = module.cloudflare_edge.cloudflare_ipv6_cidrs
  aop_ca_cert_pem              = var.aop_ca_cert_pem
  labels                       = local.labels
}

# Automated cross-cloud Certificate Manager DNS validation CNAME in Cloudflare
resource "cloudflare_dns_record" "gcp_cert_dns_auth" {
  zone_id = var.cloudflare_zone_id
  name    = trimsuffix(module.gcp_edge.certificate_dns_auth_record[0].name, ".")
  type    = module.gcp_edge.certificate_dns_auth_record[0].type
  content = trimsuffix(module.gcp_edge.certificate_dns_auth_record[0].data, ".")
  ttl     = 300
  proxied = false
  comment = "Google Certificate Manager DNS-01 validation for ${local.api_hostname}"
}

# 7. Observability: Uptime Checks & Runbook-Linked Alert Policies
module "gcp_observability" {
  source = "../modules/gcp/observability"

  project_id             = var.project_id
  environment            = local.environment
  api_hostname           = local.api_hostname
  pay_hostname           = local.pay_hostname
  postgres_instance_name = module.gcp_data.postgres_instance_name
  valkey_instance_id     = module.gcp_data.valkey_instance_id
  valkey_has_replicas    = var.valkey_replica_count > 0
  pager_email            = var.pager_email
  team_email             = var.team_email
}

# 8. Cloud Build Inline CD Trigger (Google-2FA approval gate on main push, D-185)
module "gcp_cloudbuild" {
  count  = var.cloudbuild_github_connection_name != null ? 1 : 0
  source = "../modules/gcp/cloudbuild"

  project_id                      = var.project_id
  region                          = var.region
  environment                     = local.environment
  github_connection_name          = var.cloudbuild_github_connection_name
  github_repository               = var.cloudbuild_github_repository
  artifact_registry_repository    = module.gcp_compute.artifact_registry_repository
  artifact_registry_repository_id = module.gcp_compute.artifact_registry_repository_id
  api_hostname                    = local.api_hostname
  api_service_name                = module.gcp_compute.api_service_name
  monitor_worker_pool_name        = module.gcp_compute.monitor_worker_pool_name
  sweeper_worker_pool_name        = module.gcp_compute.sweeper_worker_pool_name
  relay_worker_pool_name          = module.gcp_compute.relay_worker_pool_name
  migrate_job_name                = module.gcp_compute.migrate_job_name
  check_readiness_job_name        = module.gcp_compute.check_readiness_job_name
  approval_notification_emails    = coalesce(var.cloudbuild_approval_emails, [var.team_email])
  labels                          = local.labels
  runtime_service_account_emails = {
    api     = local.sa_emails.api
    monitor = local.sa_emails.monitor
    sweeper = local.sa_emails.sweeper
    relay   = local.sa_emails.relay
    migrate = local.sa_emails.migrate
  }

  depends_on = [google_project_service.apis]
}
