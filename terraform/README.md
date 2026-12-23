# zkpay v2 Infrastructure as Code (`app/terraform/`)

Unified **Google Cloud + Cloudflare** Terraform configuration for zkpay v2 (`D-137`, `D-167`, `D-177`, `D-178`, `D-181`, `D-182`, `D-183`, `D-185`, `D-186`).

Both clouds are managed in one unified live state (`live/`) serving both testnets and mainnets on `zkpay.cc`, while Cloudflare edge configuration stays isolated inside the cloud-agnostic `modules/cloudflare-edge/` module so backend compute can be moved to another cloud provider by replacing `modules/gcp/*` and passing the new origin IP.

## Architecture & Cross-Cloud Wiring

```mermaid
flowchart LR
  subgraph CF["Cloudflare (modules/cloudflare-edge)"]
    DNS["DNS, IP rate limits<br/>origin pull certificate"]
    PAGES["Pages: pay, dashboard"]
    DO["Worker domain: rt.zkpay.cc"]
  end

  subgraph GCP["Google Cloud (modules/gcp/*)"]
    CB["Cloud Build trigger<br/>(cloudbuild)"]
    ALB["Load balancer + Cloud Armor<br/>mTLS (edge)"]
    subgraph RUN["Cloud Run (compute)"]
      API["api"]
      MONITOR["monitor"]
      WORKER["worker:<br/>sweeper + relay"]
      JOBS["jobs: migrate,<br/>check-readiness"]
    end
    subgraph VPC["VPC (network)"]
      FW["Firewall on tag worker:<br/>5432, 6379 only"]
      DB[("Cloud SQL,<br/>Valkey (data)")]
    end
    KMS["Cloud KMS<br/>(kms-operator)"]
  end

  RPC["RPC providers"]
  MERCHANTS["Merchant endpoints"]

  DNS --> PAGES
  DNS --> DO
  DNS -- "api.zkpay.cc" --> ALB
  ALB --> API
  CB -- "approved rollout" --> RUN
  API --> DB
  MONITOR --> DB
  JOBS --> DB
  WORKER --> FW --> DB
  API -- "direct, no NAT" --> RPC
  MONITOR -- "direct, no NAT" --> RPC
  WORKER -- "direct, no NAT" --> RPC
  WORKER --> KMS
  WORKER -- "webhooks" --> MERCHANTS
  WORKER -- "OIDC push" --> DO
```

The module that creates each piece is in parentheses. How one module's outputs feed the next is in the `docs` repo, `09-operations.md` "Infrastructure as code".

## Directory Layout

| Path | Purpose |
| --- | --- |
| `bootstrap/` | Applied once locally: CMEK-encrypted, versioned GCS state bucket (`zkpay-tfstate-*`, one per project). Zero GitHub WIF pools or CI service accounts (`D-185`). |
| `modules/gcp/network/` | VPC, Direct VPC egress subnet, Private Services Access, Memorystore PSC policy, the `worker` egress firewall, and Global Static API IP. |
| `modules/gcp/kms-operator/` | Cloud KMS keyring, secp256k1 HSM keys (EVM + Sui), Ed25519 software key (Solana), Cloud SQL CMEK key, and strict least-privilege `roles/cloudkms.signer` IAM (`worker` only; zero KMS on `api`/`monitor`). |
| `modules/gcp/data/` | Cloud SQL `POSTGRES_18` (private IP, CMEK, PITR, 14-day backups, Query Insights), Memorystore for Valkey `VALKEY_9_1` (`noeviction`, TLS, `TOKEN_AUTH`), and minimal 5-secret Secret Manager matrix (`D-183`). |
| `modules/gcp/compute/` | Artifact Registry (`immutable_tags = true`), `api` Cloud Run service, `monitor` and `worker` worker pools, and `migrate` & `check-readiness` jobs. Enforces explicit version-tagged images (`D-177`). |
| `modules/gcp/cloudbuild/` | Dedicated least-privilege `zkpay-cloudbuild` SA, 2nd-gen GitHub repo link, **inline** Cloud Build trigger on `main` push with `approval_required = true` (Google 2FA gate, Trivy CRITICAL scan before push, expand-only migrate, worker heartbeat check + auto-rollback, live `/readyz` version verification), and native GCP Application Integration workflow emailing `PENDING` build approvals from `noreply-application-integration@google.com` (`D-185`). |
| `modules/gcp/edge/` | Global External ALB, Serverless NEG, Certificate Manager managed TLS cert, SSL policy (`>= TLS 1.2`), HTTP -> HTTPS 301 redirect, Cloud Armor (allowing live Cloudflare CIDRs only), ALB mTLS, and 90-day ALB access logs. |
| `modules/gcp/observability/` | Cloud Monitoring notification channels, external HTTPS uptime checks (`/readyz`, `pay.zkpay.cc`), and runbook-linked page alerts. |
| `modules/cloudflare-edge/` | **100% cloud-agnostic** Cloudflare DNS, zone TLS settings, edge IP rate-limiting ruleset (`POST /v2/payments`, `POST /v2/orders`, `POST /v2/incidents/address-mismatch`, `GET /v2/auth/nonce`), per-hostname Authenticated Origin Pulls, Pages projects + custom domains, and `rt.zkpay.cc` Worker custom domain. |
| `live/` | Single unified stack running Phase-1 testnets (`NETWORK_ENV=testnet`) and promoted in place to Phase-2 mainnets + testnets (`NETWORK_ENV=all`, `D-182`). |

## Processes and Network Egress

`api`, `monitor` and `worker` run from one image. `worker` starts the sweeper and the relay in one process (`args = ["sweeper", "relay"]`). Splitting them again takes two pools with one role each and no application code change, but the deploy scripts name their pools and have to learn the new one; the steps are in the `docs` repo, `09-operations.md` "Compute: Cloud Run". `worker` stays at exactly one instance because two sweepers running at once are not safe yet.

What each service account may read or sign is in the `docs` repo, `09-operations.md` "Keys and secrets in operation".

All three use Direct VPC egress (`D-186`) with `PRIVATE_RANGES_ONLY`. Cloud Run sends [RFC 1918, RFC 6598, `199.36.153.4/30` and `199.36.153.8/30`](https://docs.cloud.google.com/run/docs/configuring/vpc-connectors#egress-service) into the VPC and everything else [straight to the internet](https://docs.cloud.google.com/run/docs/securing/private-networking), so RPC calls, webhooks, Cloud KMS and Cloudflare pushes need no Cloud NAT. They leave from Google's shared, changing address pool. A provider or merchant that needs a fixed source IP needs `ALL_TRAFFIC` plus Cloud NAT with a static address.

`ssrfSafePost` in `libs/http` is the webhook SSRF guard. The VPC firewall is the second layer: traffic tagged `worker` reaches TCP 5432 in the Private Services Access range (Cloud SQL) and TCP 6379 in the Cloud Run subnet (the Valkey PSC endpoints), and nothing else. The deny rule covers `0.0.0.0/0`, so switching the pool to `ALL_TRAFFIC` by mistake cuts its internet access instead of opening the VPC. The metadata server (`169.254.169.254`, also DNS) is [always reachable](https://docs.cloud.google.com/firewall/docs/firewalls#alwaysallowed) and a firewall rule cannot block it, so the SSRF guard is its only protection.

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

terraform -chdir=live test
```

`terraform test` plans the modules against mocked providers. It needs no credentials and no state.

## Pointing at Another Project or Domain

Nothing in the scripts names a project, region, zone or account:

| Value | Where it comes from |
| --- | --- |
| Google Cloud project | `gcloud config get-value project` in `~/.config/gcloud-zkpay` |
| Region and state bucket | The one `zkpay-tfstate-*` bucket that `bootstrap/` created in that project |
| Cloudflare account and zone | Looked up from `root_domain` with the `cf` login |
| API host for `rollback:live` | `JWT_ISSUER` on the running `zkpay-api` |
| Account allowed to push to the realtime Worker | `zkpay-worker` in that project |

`live/live.tfvars` holds only choices: `root_domain`, the alert emails and any size overrides. For a new project, log both CLIs in, apply `bootstrap/`, write `live/live.tfvars` from the example, and plan. A project without a state bucket stops every script before it changes anything. The login overrides an older `project_id` or `region` left in that file, and Terraform warns about older Cloudflare IDs and ignores them. The `web` repo takes its domain from `ROOT_DOMAIN` in `scripts/deploy-live.sh`.

## Creating or Replacing a Workload

`bootstrap_app_image_tag` has no default. Terraform uses it only when it creates or replaces a service, pool or job, and `ignore_changes` leaves running workloads alone. `pnpm tf:plan` and `pnpm tf:apply` set it to the release `zkpay-monitor` runs now. For another release, or before that pool exists, set `TF_VAR_bootstrap_app_image_tag` to one that is in Artifact Registry and supports every role in the config. A value in `live/live.tfvars` is ignored. Images built before the combined command line read only the first argument, so `["sweeper", "relay"]` on one of them starts the sweeper and silently never starts the relay.

## Cutover From the Sweeper and Relay Pools

Run this once to move the live stack from the `zkpay-sweeper` and `zkpay-relay` pools to `zkpay-worker`. Sweeps and webhooks pause from step 3 until step 5 passes, and live checkout pushes from step 3 until step 6 is deployed. Webhook deliveries wait in Postgres and go out afterwards.

```mermaid
flowchart TB
  S1["1. Note the running tag,<br/>reject other pending builds"]
  S2["2. Approve the build: new image on the old pools<br/>most webhooks fail and retry"]
  subgraph P1["Live checkout pushes paused"]
    subgraph P2["Sweeps and webhooks paused"]
      S3["3. Stop zkpay-sweeper and zkpay-relay"]
      S4["4. tf:apply: zkpay-worker created, NAT and proxy removed<br/>api billed per request, monitor may blip"]
      S5["5. check-readiness passes, test webhook arrives"]
    end
    S6["6. pnpm deploy:all in web"]
  end
  S7["7. Remove the moved block and this section"]
  S1 --> S2 --> P1
  S3 --> S4 --> S5
  P2 --> S6
  P1 --> S7
```

Before you start, check your access and read the plan while everything still runs. `pnpm tf:plan` needs the Google login for `~/.config/gcloud-zkpay` and a `cf` login named `zkpay`. Run the plan and compare it with the list in step 4. Do not apply it. Keep `project_id`, `cloudflare_account_id` and `cloudflare_zone_id` in `live/live.tfvars` until you no longer need to roll back, because the previous commit cannot plan without them.

Log in to Cloudflare in the browser, with 2FA:

```bash
unset CLOUDFLARE_API_TOKEN
CLOUDFLARE_AUTH_USE_KEYRING=false npx cf@1.3.0 auth create zkpay --scopes account:read zone.read zone-settings.write dns.write zone-waf.write zone-transform-rules.write sanitize.write ssl-and-certificates.write pages:write workers_scripts:write
```

The script takes the token from that login and refuses to start when a scope is missing or the token has less than 20 minutes left. Tokens last one hour, so log in again right before step 3, while everything still runs. `cf` can renew the login without the browser until you delete it, so run `npx cf@1.3.0 auth delete zkpay` once you no longer need to roll back. The Wrangler login cannot replace it, because it has no access to DNS, zone settings, rate limits or origin certificates.

The commands below use the project and region of the same Google login. Set them in the shell you will use, from the `app` repo, and check the line it prints:

```bash
source scripts/gcp-login.sh
```

Step 6 runs from a clean, up-to-date `main` of the `web` repo whose CI has passed. It needs the `zkpay` Wrangler profile, a `gh` login and a git signing key, because it pushes a signed tag. Check them now, since live checkout pushes stay paused until step 6 is done:

```bash
npx wrangler@4.176.2 auth token --profile zkpay > /dev/null && gh auth status && git config user.signingkey
```

The order matters for three reasons. The new image has to be in Artifact Registry before Terraform creates the pool. The `api` code that awaits all its work has to be live before Terraform turns on request-based billing. The old sweeper has to be stopped before the new one starts.

1. Write down the image tag that runs now. It is the rollback target. Reject every pending Cloud Build approval except the one for the commit you are releasing.

   ```bash
   gcloud run worker-pools describe zkpay-sweeper --project="$PROJECT_ID" --region="$REGION" --format='value(spec.template.spec.containers[0].image)'
   ```

2. Approve the build for that commit. It was queued by the old trigger, so it rolls the new image out to the old pools, which still work with one role each. Note the new tag. The new relay no longer uses the proxy and the old firewall blocks direct webhooks, so most deliveries fail and retry until the cutover is done. Continue right away.

3. Stop both old pools, then check that each one logged `process_signal_received` for this stop. Cloud Run kills an instance 10 seconds after that signal.

   ```bash
   for pool in zkpay-sweeper zkpay-relay; do
     gcloud beta run worker-pools update "$pool" --project="$PROJECT_ID" --region="$REGION" --scaling=0
   done
   gcloud logging read 'resource.type="cloud_run_worker_pool" AND jsonPayload.message="process_signal_received"' --project="$PROJECT_ID" --freshness=10m --format='value(timestamp,resource.labels.worker_pool_name)'
   ```

4. Plan and apply. The first lines must name the new tag from step 2.

   ```bash
   pnpm tf:plan
   pnpm tf:apply
   ```

   The plan must show:

   - Replace: `google_cloud_run_v2_worker_pool.worker`, moved from `sweeper`. Terraform destroys the old pool first and creates the new one after its secret access, KMS access and firewall rules exist.
   - Destroy: the relay pool, the Smokescreen VM group, template, health check, load balancer, address and subnet, Cloud NAT and its router, the old firewall rules, and the `zkpay-sweeper`, `zkpay-relay` and `zkpay-smokescreen` service accounts with their IAM bindings.
   - Create: the `zkpay-worker` service account with its IAM bindings, three `worker` firewall rules, the "worker pool not running" alert policy, the Cloudflare URL normalization setting, and nine resources for the origin certificate: five `tls_*`, two `cloudflare_authenticated_origin_pulls*`, the trust config and the server TLS policy.
   - Update in place: `api`, `monitor`, both jobs, the Cloud Build trigger, the HTTPS proxy, the Cloudflare rate-limit ruleset and seven alert policies, where only the runbook text changes.

   Stop if it touches a KMS key (`prevent_destroy` would also fail the plan), Cloud SQL, Valkey, the VPC, the `zkpay-cloudrun` subnet, the Private Services Access range or the Memorystore PSC policy. The new design still uses all of them.

   `monitor` can lose its RPC connections for a moment while Cloud NAT goes away and its new revision starts. It resumes from its saved cursor. If creating `zkpay-worker` fails with a permission error on a secret, the new IAM binding has not propagated yet: wait two minutes and apply again. The old sweeper is already gone, so the retry is safe.

   Terraform also turns on mutual TLS between Cloudflare and the load balancer in this apply. Cloudflare confirms the certificate before every edge location uses it, so requests can fail for a few minutes. If `https://api.zkpay.cc/readyz` still fails after 10 minutes, turn the check off while you look into it. The next apply turns it back on.

   ```bash
   gcloud compute target-https-proxies update zkpay-api-https-proxy --project="$PROJECT_ID" --global --clear-server-tls-policy
   ```

5. Verify. The job passes only when `monitor`, `sweeper` and `relay` all report a heartbeat on the new tag.

   ```bash
   gcloud run jobs execute zkpay-check-readiness --project="$PROJECT_ID" --region="$REGION" --wait
   curl -fsS https://api.zkpay.cc/readyz
   ```

   Check that the load balancer refuses anyone who is not Cloudflare. The second command must fail with a TLS or connection error and no HTTP status. A `403` means only the IP allow-list stopped it and mutual TLS is off.

   ```bash
   LB_IP=$(gcloud compute forwarding-rules describe zkpay-api-https-fr --project="$PROJECT_ID" --global --format='value(IPAddress)')
   curl -sS --resolve "api.zkpay.cc:443:${LB_IP}" https://api.zkpay.cc/readyz
   ```

   Send a test webhook from the dashboard and check that it arrives.

6. Deploy the web apps: the realtime Worker, the pay page and the dashboard. The Worker accepts pushes only from the service account in `REALTIME_OIDC_ALLOWED_EMAIL`, so it refuses every push from `zkpay-worker` until this is deployed. Webhooks and payments are not affected, but an open checkout page gets no updates until it reloads or reconnects, because it polls only while its WebSocket is closed. The deploy script sets it to the `zkpay-worker` account of the project you are logged in to, and stops if that account does not exist. The dashboard from before this release still asks for email addresses, and the new `api` refuses an invoice whose customer has one, so do not leave it running. Do not run `pnpm deploy:realtime` or `pnpm deploy:all` before this step. Until step 4 creates that account they stop by themselves.

   ```bash
   pnpm deploy:all
   ```

   Open a testnet checkout, pay it, and check in the browser's network panel that status frames arrive on the `rt.zkpay.cc` WebSocket.

7. Remove the `moved` block in `modules/gcp/compute/main.tf` and this section. A build queued before step 4 still names the old pools: reject it and run the trigger again.

### Rollback

- After step 2 or 3, before the apply: if you stopped the pools, set each one back with `--scaling=1` first. Then, from the previous commit, run `pnpm rollback:live <old-tag>`.
- After the apply, with a bad release: `pnpm rollback:live <tag>` works for any release that supports the combined command line. There is none before the first cutover, so use the next option.
- After the apply, back to the old topology: if step 6 is done, run `REALTIME_OIDC_ALLOWED_EMAIL="zkpay-relay@${PROJECT_ID}.iam.gserviceaccount.com" pnpm deploy:realtime` in the `web` repo. The new pay page and dashboard can stay, because the old `api` accepts what they send. Check that `live/live.tfvars` in the checkout of the previous commit has the three IDs from "Before you start". The scripts of the previous commit do not know the `cf` login, so log in as above and load its token before you stop anything: `export CLOUDFLARE_API_TOKEN="$(jq -r .oauth_token "$HOME/Library/Preferences/cloudflare/config/zkpay.json")"`. Stop the worker with `gcloud beta run worker-pools update zkpay-worker --project="$PROJECT_ID" --region="$REGION" --scaling=0` and wait for its `process_signal_received` log line. Run the `--clear-server-tls-policy` command from step 4, because Google refuses to delete a policy the proxy still uses. From the previous commit, run `TF_VAR_bootstrap_app_image_tag=<old-tag> pnpm tf:apply`, then `unset CLOUDFLARE_API_TOKEN` and `pnpm rollback:live <old-tag>` to move `api`, `monitor` and the jobs back as well. Stopping first matters here: the previous commit has no `moved` block, so nothing orders the old sweeper after the worker. Never run an image from before the cutover on `zkpay-worker`.

## Resetting the Testnet Database

Set the project and region first, from the `app` repo, and check the line it prints, because step 2 deletes a database:

```bash
source scripts/gcp-login.sh
```

Run this once, after a release that edits `CoreV2Schema` in place is live. The migration table already lists that migration, so `migrate` skips it on the existing database, and only an empty one gets the new schema. The release itself runs on both.

This permanently deletes every merchant, API key, webhook endpoint, order and payment record. Funds do not move, but a deposit that is not swept yet will not be detected or swept again, even if its payment ID is registered again: the monitor only looks forward. Sweep anything that matters first. The api and the workers are down from step 1 to step 4. Never run it once mainnet is enabled.

1. Stop everything that holds a database connection. Postgres refuses to drop a database that is in use.

   ```bash
   gcloud run services update zkpay-api --project="$PROJECT_ID" --region="$REGION" --scaling=0
   for pool in zkpay-monitor zkpay-worker; do
     gcloud beta run worker-pools update "$pool" --project="$PROJECT_ID" --region="$REGION" --scaling=0
   done
   ```

2. Drop the database and create it again, empty.

   ```bash
   gcloud sql databases delete zkpay --instance=zkpay-pg18 --project="$PROJECT_ID"
   gcloud sql databases create zkpay --instance=zkpay-pg18 --project="$PROJECT_ID"
   ```

3. Build the schema.

   ```bash
   gcloud run jobs execute zkpay-migrate --project="$PROJECT_ID" --region="$REGION" --wait
   ```

4. Start everything again and check it.

   ```bash
   gcloud run services update zkpay-api --project="$PROJECT_ID" --region="$REGION" --scaling=auto
   for pool in zkpay-monitor zkpay-worker; do
     gcloud beta run worker-pools update "$pool" --project="$PROJECT_ID" --region="$REGION" --scaling=1
   done
   gcloud run jobs execute zkpay-check-readiness --project="$PROJECT_ID" --region="$REGION" --wait
   curl -fsS https://api.zkpay.cc/readyz
   ```

5. Run `pnpm tf:plan`. It must show no change to the database or the pools. It may show the `scaling` block of `zkpay-api`, because `--scaling=0` clears the maximum instance count: run `pnpm tf:apply` to put it back.

Backups of the old data stay on the instance until they expire: 14 daily backups and 7 days of transaction logs. For 24 hours after the reset, an anonymous caller that repeats an old registration from the same IP gets the saved response from Valkey and nothing is registered. Use a new payment ID for tests. After the reset, do not roll `api` back to a release from before the schema edit.

## Switching Backend Cloud Provider

1. Replace `modules/gcp/*` in `live/main.tf` with the new provider's modules (e.g., `modules/aws/*` or `modules/hetzner/*`).
2. Wire the new origin load balancer IP into `module.cloudflare_edge.api_origin_ip`.
3. Pass `module.cloudflare_edge.cloudflare_ipv4_cidrs` and `cloudflare_ipv6_cidrs` into the new origin firewall/WAF and `module.cloudflare_edge.aop_ca_cert_pem` into its mTLS trust store.
4. `modules/cloudflare-edge/` requires **zero** resource edits.
