# zkpay v2 Infrastructure as Code (`app/terraform/`)

Unified **Google Cloud + Cloudflare** Terraform configuration for zkpay v2 (`D-137`, `D-167`, `D-177`, `D-178`, `D-181`, `D-182`, `D-183`, `D-185`).

Both clouds are managed in one unified live state (`live/`) serving both testnets and mainnets on `zkpay.cc`, while Cloudflare edge configuration stays isolated inside the cloud-agnostic `modules/cloudflare-edge/` module so backend compute can be moved to another cloud provider by replacing `modules/gcp/*` and passing the new origin IP.

## Architecture & Cross-Cloud Wiring

```mermaid
flowchart LR
  subgraph CF["Cloudflare (modules/cloudflare-edge/)"]
    DNS["DNS: api, pay, app, rt"]
    WAF["Edge IP Rate Limits (D-167)"]
    AOP["Authenticated Origin Pulls (mTLS)"]
    PAGES["Pages: pay, dashboard"]
    DO["Workers DO Domain: rt.zkpay.cc"]
    CFIPS["data.cloudflare_ip_ranges"]
  end

  subgraph GCP["Google Cloud (modules/gcp/*)"]
    IP["Global Static IP (network)"]
    ALB["External ALB + Cloud Armor + mTLS (edge)"]
    API["Cloud Run Service: api (60s HTTP)"]
    WORKERS["Worker Pools: monitor, sweeper, relay"]
    MIG["Cloud Run Jobs: migrate, check-readiness"]
    CB["Cloud Build Inline Trigger (approval_required=true)"]
    PROXY["Internal Smokescreen Proxy (WH-04)"]
    DB["Cloud SQL PostgreSQL 18 + Valkey 9.1 noeviction (data)"]
    KMS["Cloud KMS: EVM/Sui HSM + Solana Ed25519 (kms-operator)"]
  end

  IP -- "api_origin_ip" --> DNS
  CFIPS -- "ipv4/ipv6 cidrs" --> ALB
  DNS --> WAF --> AOP --> ALB --> API --> DB
  WORKERS --> DB
  WORKERS -- "sweeper/relay only" --> KMS
  WORKERS -- "relay webhooks" --> PROXY
  WORKERS -- "relay OIDC push" --> DO
  CB -- "Google-2FA approved rollout" --> MIG
  CB -- "Google-2FA approved rollout" --> API
  CB -- "Google-2FA approved rollout" --> WORKERS
```

## Directory Layout

| Path | Purpose |
| --- | --- |
| `bootstrap/` | Applied once locally: CMEK-encrypted, versioned GCS state bucket (`zkpay-tfstate-518416`). Zero GitHub WIF pools or CI service accounts (`D-185`). |
| `modules/gcp/network/` | VPC, Direct VPC egress subnet, Smokescreen subnet, Private Services Access, Memorystore PSC policy, Cloud NAT, firewalls, and Global Static API IP. |
| `modules/gcp/kms-operator/` | Cloud KMS keyring, secp256k1 HSM keys (EVM + Sui), Ed25519 software key (Solana), Cloud SQL CMEK key, and strict least-privilege `roles/cloudkms.signer` IAM (`sweeper` + `relay` only; zero KMS on `api`/`monitor`). |
| `modules/gcp/data/` | Cloud SQL `POSTGRES_18` (private IP, CMEK, PITR, 14-day backups, Query Insights), Memorystore for Valkey `VALKEY_9_1` (`noeviction`, TLS, `TOKEN_AUTH`), and minimal 5-secret Secret Manager matrix (`D-183`). |
| `modules/gcp/compute/` | Artifact Registry (`immutable_tags = true`), `api` Cloud Run service, `monitor`/`sweeper`/`relay` worker pools, `migrate` & `check-readiness` jobs, and internal Smokescreen proxy MIG + ILB. Enforces explicit version-tagged images (`D-177`). |
| `modules/gcp/cloudbuild/` | Dedicated least-privilege `zkpay-cloudbuild` SA, 2nd-gen GitHub repo link, **inline** Cloud Build trigger on `main` push with `approval_required = true` (Google 2FA gate, Trivy CRITICAL scan before push, expand-only migrate, worker heartbeat check + auto-rollback, live `/readyz` version verification), and native GCP Application Integration workflow emailing `PENDING` build approvals from `noreply-application-integration@google.com` (`D-185`). |
| `modules/gcp/edge/` | Global External ALB, Serverless NEG, Certificate Manager managed TLS cert, SSL policy (`>= TLS 1.2`), HTTP→HTTPS 301 redirect, Cloud Armor (allowing live Cloudflare CIDRs only), optional ALB mTLS, and 90-day ALB access logs. |
| `modules/gcp/observability/` | Cloud Monitoring notification channels, external HTTPS uptime checks (`/readyz`, `pay.zkpay.cc`), and runbook-linked page alerts. |
| `modules/cloudflare-edge/` | **100% cloud-agnostic** Cloudflare DNS, zone TLS settings, edge IP rate-limiting ruleset (`POST /v2/payments`, `/v2/orders`, `/v2/auth/challenge`), per-hostname Authenticated Origin Pulls, Pages projects + custom domains, and `rt.zkpay.cc` Worker custom domain. |
| `live/` | Single unified stack (`zkpay-518416`, `us-central1`) running Phase-1 testnets (`NETWORK_ENV=testnet`) and promoted in place to Phase-2 mainnets + testnets (`NETWORK_ENV=all`, `D-182`). |

## Terraform vs CD / Wrangler Ownership Boundary

| Resource | Owner | Why |
| --- | --- | --- |
| Cloud Run services, worker pools, jobs, env vars, IAM, Cloud Build trigger | **Terraform (`pnpm tf:apply`)** | Infrastructure topology, least-privilege IAM, and immutable inline deploy steps |
| Running backend container image version tag (`<repo>:<version>`) | **GCP Cloud Build (`zkpay-deploy-live`)** | `lifecycle { ignore_changes }` prevents `terraform apply` from reverting deployed releases |
| Cloudflare DNS, zone TLS, WAF/rate limits, AOP, Pages projects & custom domains, `rt.zkpay.cc` Worker domain | **Terraform (`pnpm tf:apply`)** | Single source of truth synced with origin IP & Cloud Armor CIDRs |
| Cloudflare Pages builds & `web/apps/realtime` Worker bundle + DO SQLite `[[migrations]]` | **Local keyless Wrangler (`web`: `pnpm deploy:all`)** | Zero Cloudflare tokens in GitHub or GCP; preserves Durable Object SQLite migrations |
| Secret Manager values (`DATABASE_URL`, `JWT_SECRET`, etc.) | **Out-of-band (`gcloud secrets versions add`)** | Zero secret plaintext in git or Terraform state |

## Local Validation

```bash
terraform fmt -check -recursive

for dir in bootstrap live; do
  terraform -chdir="$dir" init -backend=false
  terraform -chdir="$dir" validate
done
```

## Switching Backend Cloud Provider

1. Replace `modules/gcp/*` in `live/main.tf` with the new provider's modules (e.g., `modules/aws/*` or `modules/hetzner/*`).
2. Wire the new origin load balancer IP into `module.cloudflare_edge.api_origin_ip`.
3. Pass `module.cloudflare_edge.cloudflare_ipv4_cidrs` and `cloudflare_ipv6_cidrs` into the new origin firewall/WAF and load the same AOP CA cert for origin mTLS.
4. `modules/cloudflare-edge/` requires **zero** resource edits.
