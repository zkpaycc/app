# zkpay v2 Infrastructure as Code (`app/terraform/`)

Unified **Google Cloud + Cloudflare** Terraform configuration for zkpay v2 (`D-137`, `D-167`, `D-177`, `D-178`).

Both clouds are managed in one state per environment (`envs/staging`, `envs/production`) so cross-cloud wiring stays drift-free, while Cloudflare edge configuration is isolated inside the cloud-agnostic `modules/cloudflare-edge/` module so backend compute can be moved to another cloud provider by replacing `modules/gcp/*` and passing the new origin IP.

## Architecture & Cross-Cloud Wiring

```mermaid
flowchart LR
  subgraph CF["Cloudflare (modules/cloudflare-edge/)"]
    DNS["DNS: api, pay, app, rt, @"]
    WAF["Edge IP Rate Limits (D-167)"]
    AOP["Authenticated Origin Pulls (mTLS)"]
    PAGES["Pages: pay, dashboard, pos, homepage"]
    DO["Workers DO Domain: rt.zkpay.cc"]
    CFIPS["data.cloudflare_ip_ranges"]
  end

  subgraph GCP["Google Cloud (modules/gcp/*)"]
    IP["Global Static IP (network)"]
    ALB["External ALB + Cloud Armor + mTLS (edge)"]
    API["Cloud Run Service: api (60s HTTP)"]
    WORKERS["Worker Pools: monitor, sweeper, relay"]
    MIG["Cloud Run Job: migrate"]
    PROXY["Internal Smokescreen Proxy (WH-04)"]
    DB["Cloud SQL PostgreSQL 18 HA + Valkey noeviction (data)"]
    KMS["Cloud KMS: EVM/Sui HSM + Solana Ed25519 (kms-operator)"]
  end

  IP -- "api_origin_ip" --> DNS
  CFIPS -- "ipv4/ipv6 cidrs" --> ALB
  DNS --> WAF --> AOP --> ALB --> API --> DB
  WORKERS --> DB
  WORKERS -- "sweeper/relay only" --> KMS
  WORKERS -- "relay webhooks" --> PROXY
  WORKERS -- "relay realtime push" --> DO
```

## Directory Layout

| Path | Purpose |
| --- | --- |
| `bootstrap/` | Applied once manually: CMEK-encrypted GCS state bucket, separate staging & production GitHub Actions WIF pools (`SEC-07`, `D-151`), and zero-key CI/CD service accounts. |
| `modules/gcp/network/` | VPC, Direct VPC egress subnet, Smokescreen subnet, Private Services Access, Memorystore PSC policy, Cloud NAT, firewalls, and Global Static API IP. |
| `modules/gcp/kms-operator/` | Cloud KMS keyring, secp256k1 HSM keys (EVM + Sui), Ed25519 software key (Solana), Cloud SQL CMEK key, and strict least-privilege `roles/cloudkms.signer` IAM (`sweeper` + `relay` only; zero KMS on `api`/`monitor`). |
| `modules/gcp/data/` | Cloud SQL `POSTGRES_18` (private IP, HA in prod, CMEK, PITR, 14-day backups, Query Insights), Managed Valkey (`noeviction`, TLS, IAM auth, cross-zone replica in prod), and Secret Manager secret shells + per-role accessor IAM. |
| `modules/gcp/compute/` | Artifact Registry (`immutable_tags = true`), `api` Cloud Run service, `monitor`/`sweeper`/`relay` worker pools, `migrate` job, and internal Smokescreen proxy MIG + ILB. Enforces explicit version-tagged images (rejects `:latest` and `@sha256:` at plan time per `D-177`). |
| `modules/gcp/edge/` | Global External ALB, Serverless NEG, Certificate Manager managed TLS cert, SSL policy (`>= TLS 1.2`), HTTP→HTTPS 301 redirect, Cloud Armor (allowing live Cloudflare CIDRs only + backup rate limit), optional ALB mTLS, and 90-day ALB access logs. |
| `modules/gcp/observability/` | Cloud Monitoring notification channels, external HTTPS uptime checks (`/readyz`, `pay.<domain>`), and runbook-linked page alerts. |
| `modules/cloudflare-edge/` | **100% cloud-agnostic** Cloudflare DNS, zone TLS settings, edge IP rate-limiting ruleset (`POST /v2/payments`, `/v2/orders`, `/v2/auth/challenge`), per-hostname Authenticated Origin Pulls, Pages projects + custom domains, and `rt.<domain>` Worker custom domain. |
| `envs/staging/` | Testnets-only environment (`eip155:11155111,84532,97`, Solana devnet, Sui testnet). |
| `envs/production/` | Focused v2.0 mainnet launch (`eip155:1,8453,56`, Solana mainnet, Sui mainnet; `D-178`). |

## Terraform vs CD / Wrangler Ownership Boundary

| Resource | Owner | Why |
| --- | --- | --- |
| Cloud Run services, worker pools, jobs, env vars, IAM | **Terraform** | Infrastructure topology & least-privilege security |
| Running backend container image version tag (`<repo>:<version>`) | **CD (`cd.yml`)** | `lifecycle { ignore_changes }` prevents `terraform apply` from reverting deployed releases |
| Cloudflare DNS, zone TLS, WAF/rate limits, AOP, Pages projects & custom domains, `rt.<domain>` Worker domain | **Terraform** | Single source of truth synced with origin IP & Cloud Armor CIDRs |
| Cloudflare Pages builds & `web/apps/realtime` Worker bundle + DO SQLite `[[migrations]]` | **Wrangler CD (`web/.github/workflows/*`)** | Avoids state conflict with Durable Object SQLite migrations and PR preview deployments |
| Secret Manager values (`DATABASE_URL`, `JWT_SECRET`, RPC keys, etc.) | **Out-of-band (`gcloud secrets versions add`)** | Zero secret plaintext in git or Terraform state |

## Local Validation

```bash
# Format check across all stacks & modules
terraform fmt -check -recursive

# Validate every root stack offline against pinned providers
for dir in bootstrap envs/staging envs/production; do
  terraform -chdir="$dir" init -backend=false
  terraform -chdir="$dir" validate
done
```

## Switching Backend Cloud Provider

1. Replace `modules/gcp/*` in `envs/<env>/main.tf` with the new provider's modules (e.g., `modules/aws/*` or `modules/hetzner/*`).
2. Wire the new origin load balancer IP into `module.cloudflare_edge.api_origin_ip`.
3. Pass `module.cloudflare_edge.cloudflare_ipv4_cidrs` and `cloudflare_ipv6_cidrs` into the new origin firewall/WAF and load the same AOP CA cert for origin mTLS.
4. `modules/cloudflare-edge/` requires **zero** resource edits.
