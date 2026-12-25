# zkpay v2 Infrastructure as Code (`app/terraform/`)

Unified **Google Cloud + Cloudflare** Terraform configuration for zkpay v2 (`D-137`, `D-167`, `D-177`, `D-178`, `D-181`, `D-182`, `D-183`, `D-185`, `D-186`).

Both clouds are managed in one unified live state (`live/`) serving both testnets and mainnets on `zkpay.cc`, while Cloudflare edge configuration stays isolated inside the cloud-agnostic `modules/cloudflare-edge/` module so backend compute can be moved to another cloud provider by replacing `modules/gcp/*` and passing the new origin IP.

## Architecture & Cross-Cloud Wiring

```mermaid
flowchart LR
  subgraph CF["Cloudflare (modules/cloudflare-edge)"]
    DNS["DNS, IP rate limits<br/>origin pull certificate"]
    PAGES["Pages: homepage, pay,<br/>dashboard, docs"]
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
| `modules/gcp/kms-operator/` | Cloud KMS keyring, secp256k1 HSM keys (EVM + Sui), Ed25519 software key (Solana), Cloud SQL CMEK key, the request for enough signatures a second, and strict least-privilege `roles/cloudkms.signer` IAM (`worker` only; zero KMS on `api`/`monitor`). |
| `modules/gcp/data/` | Cloud SQL `POSTGRES_18` (private IP, CMEK, PITR, 14-day backups, Query Insights), Memorystore for Valkey `VALKEY_9_1` (`noeviction`, TLS, `TOKEN_AUTH`), and minimal 5-secret Secret Manager matrix (`D-183`). |
| `modules/gcp/compute/` | Artifact Registry (`immutable_tags = true`), `api` Cloud Run service, `monitor` and `worker` worker pools, and `migrate` & `check-readiness` jobs. Enforces explicit version-tagged images (`D-177`). |
| `modules/gcp/cloudbuild/` | Dedicated least-privilege `zkpay-cloudbuild` SA, 2nd-gen GitHub repo link, **inline** Cloud Build trigger on `main` push with `approval_required = true` (Google 2FA gate, Trivy CRITICAL scan before push, expand-only migrate, worker heartbeat check + auto-rollback, live `/readyz` version verification), and native GCP Application Integration workflow emailing `PENDING` build approvals from `noreply-application-integration@google.com` (`D-185`). |
| `modules/gcp/edge/` | Global External ALB, Serverless NEG, Certificate Manager managed TLS cert, SSL policy (`>= TLS 1.2`), HTTP -> HTTPS 301 redirect, Cloud Armor (allowing live Cloudflare CIDRs only), ALB mTLS, and 90-day ALB access logs. |
| `modules/gcp/observability/` | Cloud Monitoring notification channels, external HTTPS uptime checks (`/readyz`, `pay.zkpay.cc`), and runbook-linked page alerts. |
| `modules/cloudflare-edge/` | **100% cloud-agnostic** Cloudflare DNS, zone TLS settings, edge IP rate-limiting ruleset (`POST /v2/payments`, `GET /v2/auth/nonce`), per-hostname Authenticated Origin Pulls, Pages projects + custom domains, the `www` redirect, a rule that keeps Cloudflare from changing our pages, mail for `support@zkpay.cc`, and `rt.zkpay.cc` Worker custom domain. |
| `live/` | Single unified stack running Phase-1 testnets (`NETWORK_ENV=testnet`) and promoted in place to Phase-2 mainnets + testnets (`NETWORK_ENV=all`, `D-182`). |

## Processes and Network Egress

`api`, `monitor` and `worker` run from one image. `worker` starts the sweeper and the relay in one process (`args = ["sweeper", "relay"]`). Splitting them again takes two pools with one role each and no application code change, but the deploy scripts name their pools and have to learn the new one; the steps are in the `docs` repo, `09-operations.md` "Compute: Cloud Run". `worker` stays at exactly one instance: a second sweeper would only wait, because one at a time holds the lease of a network.

What each service account may read or sign is in the `docs` repo, `09-operations.md` "Keys and secrets in operation".

All three use Direct VPC egress (`D-186`) with `PRIVATE_RANGES_ONLY`. Cloud Run sends [RFC 1918, RFC 6598, `199.36.153.4/30` and `199.36.153.8/30`](https://docs.cloud.google.com/run/docs/configuring/vpc-connectors#egress-service) into the VPC and everything else [straight to the internet](https://docs.cloud.google.com/run/docs/securing/private-networking), so RPC calls, webhooks, Cloud KMS and Cloudflare pushes need no Cloud NAT. They leave from Google's shared, changing address pool. A provider or merchant that needs a fixed source IP needs `ALL_TRAFFIC` plus Cloud NAT with a static address.

`ssrfSafePost` in `libs/http` is the webhook SSRF guard. The VPC firewall is the second layer: traffic tagged `worker` reaches TCP 5432 in the Private Services Access range (Cloud SQL) and TCP 6379 in the Cloud Run subnet (the Valkey PSC endpoints), and nothing else. The deny rule covers `0.0.0.0/0`, so switching the pool to `ALL_TRAFFIC` by mistake cuts its internet access instead of opening the VPC. The metadata server (`169.254.169.254`, also DNS) is [always reachable](https://docs.cloud.google.com/firewall/docs/firewalls#alwaysallowed) and a firewall rule cannot block it, so the SSRF guard is its only protection.

## Terraform vs CD / Wrangler Ownership Boundary

| Resource | Owner | Why |
| --- | --- | --- |
| Cloud Run services, worker pools, jobs, env vars, IAM, Cloud Build trigger | **Terraform (`pnpm tf:apply`)** | Infrastructure topology, least-privilege IAM, and immutable inline deploy steps |
| Running backend container image version tag (`<repo>:<version>`) | **GCP Cloud Build (`zkpay-deploy-live`)** | `lifecycle { ignore_changes }` prevents `terraform apply` from reverting deployed releases |
| Cloudflare DNS, zone TLS, WAF/rate limits, AOP, Pages projects & custom domains, `www` redirect, page settings, support mail, `rt.zkpay.cc` Worker domain | **Terraform (`pnpm tf:apply`)** | Single source of truth synced with origin IP & Cloud Armor CIDRs |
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

`live/live.tfvars` holds only choices: `root_domain`, the alert emails, the support inbox and any size overrides. For a new project, log both CLIs in, apply `bootstrap/`, write `live/live.tfvars` from the example, and plan. A project without a state bucket stops every script before it changes anything. The login overrides an older `project_id` or `region` left in that file, and Terraform warns about older Cloudflare IDs and ignores them. The `web` repo takes its domain from `ROOT_DOMAIN` in `scripts/deploy-live.sh`.

## Homepage

The Pages project `zkpay-homepage` always exists, so a release can be checked on `zkpay-homepage.pages.dev` first. `manage_apex_homepage` moves the root domain to it. A domain can belong to one Pages project only, and Terraform cannot create a DNS record that is already there. If another project serves the root domain:

1. Take over the record instead of deleting it, because resolvers remember for up to half an hour that a name is gone. Put this in `live/import.tf`, set `manage_apex_homepage = true`, and read the plan. It must import one record.

   ```hcl
   import {
     to = module.cloudflare_edge.cloudflare_dns_record.pages["homepage"]
     id = "<zone id>/<record id>"
   }
   ```

2. Remove the domain from the old project in the Cloudflare dashboard and apply right away. The site is down in between.
3. Delete `live/import.tf`.

Setting the flag back to `false` deletes the record and does not bring the old site back. For that, add the domain to the old project again.

## Support Mail

Cloudflare forwards `support@<root_domain>` and `security@<root_domain>` to `support_inbox`. **It rejects mail to every other address on the domain**, so move what else is in use there first, such as the addresses of alerts and logins.

It takes two applies, because Cloudflare only forwards to an inbox whose owner agreed:

1. Set `support_inbox` in `live/live.tfvars`, which is not in git, and apply. Cloudflare mails that inbox a link. Open it.
2. Delete the MX records of the old mail provider, because Cloudflare refuses while they exist, and its SPF record, because Cloudflare adds its own only if there is none. Set `manage_support_mail = true` and apply right away. If the domain has a DMARC record, import it in the same apply. [Homepage](#homepage) shows how, and the target is `module.cloudflare_edge.cloudflare_dns_record.dmarc[0]`. With two of them, other mail servers ignore both. The apply stops before it changes any record if the inbox has not agreed yet. If the apply fails, delete `live/import.tf`, set the flag back to `false`, apply, and put the old records back before you look for the cause, because the domain gets no mail without them. Senders use the old records until those expire, so keep the old mailbox open for a day and look in both.

A new inbox works the same way: change `support_inbox`, apply, open the link, apply again. Until then mail goes to the old one.

The DMARC record then tells other mail servers to refuse mail that only claims to come from the domain. Anything besides Cloudflare that sends as the domain has to sign its mail with a DKIM key of the domain first, or that mail is refused too. `dmarc_report_address` gets the reports of those mail servers. Use the one that Cloudflare shows under Email > DMARC Management, because an address outside the domain gets none until its own domain agrees in DNS, and Cloudflare's does. Turn that page on before step 2, because it adds a DMARC record or changes the one that is there.

To go back, set `manage_support_mail = false`, apply, and create the old MX, SPF and DMARC records again. Terraform does not notice when somebody turns Email Routing off in the dashboard.

Replies go out through Cloudflare too. In the mail program, add `support@<root_domain>` as a sender with this server:

| Setting | Value |
| --- | --- |
| Server and port | `smtp.mx.cloudflare.net`, 465, SSL/TLS |
| User name | `api_token` |
| Password | An API token that can only do "Email Sending: Edit" |

Without the Workers Paid plan, Cloudflare sends only to addresses that are confirmed in the account.

## Signing Quota

Cloud KMS counts tokens per minute, and a signature with one of our HSM keys takes [4,500](https://docs.cloud.google.com/kms/quotas). A new project gets 3,000,000, which is 11 signatures a second for all webhooks, EVM sweeps and Sui sweeps together. `modules/gcp/kms-operator/` asks for 50 a second.

`quota_contact_email` has to be a Google account that may change quotas in the project, or Google refuses the request. Google decides after the apply and writes to that address. This shows what we asked for, what it granted, and `True` until it has decided:

```bash
gcloud quotas preferences list --project="$PROJECT_ID" --format='value(quotaConfig.preferredValue, quotaConfig.grantedValue, reconciling)'
```

Nothing is lost while the quota is too small. Google lets more through as long as it has room, and what gets no signature is tried again seconds later.

## Database Logins

Terraform creates two logins, each with a random password that nobody has seen: `zkpay_app` for the services and `zkpay_migrate` for the `migrate` job. On a new instance, give both a password and store their URLs in Secret Manager. `openssl rand -hex 32` makes one that needs no escaping in a URL.

```bash
gcloud sql users set-password zkpay_app --instance=zkpay-pg18 --prompt-for-password
gcloud secrets versions add zkpay-database-url-app --data-file=-
```

Cloud SQL puts every new login into [`cloudsqlsuperuser`](https://docs.cloud.google.com/sql/docs/postgres/create-manage-users), which may create more logins and databases. The services need none of that, because the first migration grants `zkpay_app` what they use. Take it away:

```bash
gcloud sql users assign-roles zkpay_app --type=BUILT_IN --instance=zkpay-pg18 --database-roles= --revoke-existing-roles
```

`zkpay_migrate` keeps it, because it creates the tables.

## Creating or Replacing a Workload

`bootstrap_app_image_tag` has no default. Terraform uses it only when it creates or replaces a service, pool or job, and `ignore_changes` leaves running workloads alone. `pnpm tf:plan` and `pnpm tf:apply` set it to the release `zkpay-monitor` runs now. For another release, or before that pool exists, set `TF_VAR_bootstrap_app_image_tag` to one that is in Artifact Registry and supports every role in the config. A value in `live/live.tfvars` is ignored. Images built before the combined command line read only the first argument, so `["sweeper", "relay"]` on one of them starts the sweeper and silently never starts the relay.

## Planning, Applying and Rolling Back

Both commands need the Google login in `~/.config/gcloud-zkpay` and a `cf` login named `zkpay`. Log in to Cloudflare in the browser, with 2FA:

```bash
unset CLOUDFLARE_API_TOKEN
CLOUDFLARE_AUTH_USE_KEYRING=false npx cf@1.3.0 auth create zkpay --scopes account:read zone.read zone-settings.write config-settings.write dns.write zone-waf.write zone-transform-rules.write sanitize.write ssl-and-certificates.write pages:write workers_scripts:write dynamic-redirect.write email-routing-address.write email-routing-rule.write email-sending.write
```

The script takes the token from that login and refuses to start when a scope is missing or the token has less than 20 minutes left. Tokens last one hour. `cf` renews an expired one without the browser on its next command, and it can do so until you delete the login, so run `npx cf@1.3.0 auth delete zkpay` when you are done. The Wrangler login cannot replace it, because it has no access to DNS, zone settings, rate limits or origin certificates.

Read the plan first:

```bash
pnpm tf:plan
```

Stop if it touches a KMS key (`prevent_destroy` would also fail it), Cloud SQL, Valkey, the VPC, the `zkpay-cloudrun` subnet, the Private Services Access range or the Memorystore PSC policy, unless that is the change you are making. Then apply it:

```bash
pnpm tf:apply
```

If creating a pool fails with a permission error on a secret, the new IAM binding has not propagated yet: wait two minutes and apply again.

After an apply that touches a workload, the network or the edge, set the project and region from the `app` repo, check the line it prints, and verify:

```bash
source scripts/gcp-login.sh
gcloud run jobs execute zkpay-check-readiness --project="$PROJECT_ID" --region="$REGION" --wait
curl -fsS https://api.zkpay.cc/readyz
```

The job passes only when `monitor`, `sweeper` and `relay` all report a heartbeat on the running tag. Then check that the load balancer refuses anyone who is not Cloudflare. The second command must fail with a TLS or connection error and no HTTP status. A `403` means only the IP allow-list stopped it and mutual TLS is off.

```bash
LB_IP=$(gcloud compute forwarding-rules describe zkpay-api-https-fr --project="$PROJECT_ID" --global --format='value(IPAddress)')
curl -sS --resolve "api.zkpay.cc:443:${LB_IP}" https://api.zkpay.cc/readyz
```

After mutual TLS is first turned on or its certificate is replaced, requests can fail for a few minutes until every Cloudflare location uses the certificate. If they still fail after 10 minutes, turn the check off while you look into it. The next apply turns it back on. Run the same command before an apply that removes the policy, because Google refuses to delete one the proxy still uses.

```bash
gcloud compute target-https-proxies update zkpay-api-https-proxy --project="$PROJECT_ID" --global --clear-server-tls-policy
```

To undo a Terraform change, revert its commit and apply. To go back to an earlier release, run `pnpm rollback:live <tag>`. It skips migrations, so a release from before the last edit of `CoreV2Schema` no longer works once the database was reset ([Resetting the Testnet Database](#resetting-the-testnet-database)). Never use an image from before `v2.0.20261223-84526b7eb9b5-785a1f`: older ones start the sweeper on `zkpay-worker` and silently never start the relay, and they do not match the current schema.

## RPC Providers and Their Keys

`live/rpc-config.json` lists the providers per network that `api`, `monitor` and `worker` use. It is committed, so it never holds a key. A provider that needs one names a variable: `"auth": "SOLANA_GRPC_AUTH"`. Terraform then creates the secret `zkpay-solana-grpc-auth`, lets those three accounts read it, and sets the variable on their workloads. Every enabled network needs a provider in the file, or the plan fails.

A workload cannot start on a secret without a value, so a new key takes three steps: create the secret, store its value, apply the rest. The value is one header line, `<header>: <key>`. Paste it when `gcloud` waits for input, then press Ctrl-D.

```bash
source scripts/gcp-login.sh
pnpm tf:apply -target=module.gcp_data
gcloud secrets versions add zkpay-solana-grpc-auth --project="$PROJECT_ID" --data-file=-
pnpm tf:apply
```

To replace a provider that has a key, add the new one first and remove the old one in a later apply. The first step above would delete the old secret while the workloads still use it. A new version of an existing secret takes effect when the workloads restart.

## Resetting the Testnet Database

Set the project and region first, from the `app` repo, and check the line it prints, because step 3 deletes a database:

```bash
source scripts/gcp-login.sh
```

Run this right after deploying a release that edits `CoreV2Schema` in place. The migration table already lists that migration, so `migrate` skips it on the existing database, and only an empty one gets the new schema. A release that renames or drops a column fails on the old schema until the reset is done, so get approval for the reset before you deploy it.

This permanently deletes every merchant, API key, webhook endpoint and payment record. Funds do not move, but a deposit that is not swept yet will not be detected or swept again, even if its payment ID is registered again: the monitor only looks forward. Sweep anything that matters first. The api and the workers are down from step 1 to step 5. Never run it once mainnet is enabled.

1. Stop everything that holds a database connection. Postgres refuses to drop a database that is in use.

   ```bash
   gcloud run services update zkpay-api --project="$PROJECT_ID" --region="$REGION" --scaling=0
   for pool in zkpay-monitor zkpay-worker; do
     gcloud beta run worker-pools update "$pool" --project="$PROJECT_ID" --region="$REGION" --scaling=0
   done
   ```

2. Empty Valkey. It holds the queues, saved responses and how far the monitor has read, all from before the reset. Valkey has no public address, so a temporary job with the settings of `zkpay-check-readiness` does it. The job must print `valkey_flushed` with `after` at 0.

   ```bash
   gcloud run jobs describe zkpay-check-readiness --project="$PROJECT_ID" --region="$REGION" --format=json \
     | jq --arg script "import { createRedisClient } from '@app/db';
         const redis = createRedisClient(process.env.REDIS_URL, { caCertPem: process.env.REDIS_TLS_CA_CERT });
         await redis.flushall();
         console.log(JSON.stringify({ message: 'valkey_flushed', after: await redis.dbsize() }));
         await redis.quit();" '
       {apiVersion, kind, metadata: {name: "zkpay-valkey-flush"}, spec: {template: .spec.template}}
       | .spec.template.metadata |= {annotations}
       | .spec.template.spec.template.spec.containers[0] |= (.command = ["/nodejs/bin/node"] | .args = ["--input-type=module", "-e", $script])' \
     > /tmp/zkpay-valkey-flush.json
   gcloud run jobs replace /tmp/zkpay-valkey-flush.json --project="$PROJECT_ID" --region="$REGION"
   gcloud run jobs execute zkpay-valkey-flush --project="$PROJECT_ID" --region="$REGION" --wait
   gcloud logging read 'resource.type="cloud_run_job" AND resource.labels.job_name="zkpay-valkey-flush" AND jsonPayload.message="valkey_flushed"' --project="$PROJECT_ID" --freshness=10m --format='value(jsonPayload.after)'
   gcloud run jobs delete zkpay-valkey-flush --project="$PROJECT_ID" --region="$REGION" --quiet
   ```

3. Drop the database and create it again, empty.

   ```bash
   gcloud sql databases delete zkpay --instance=zkpay-pg18 --project="$PROJECT_ID"
   gcloud sql databases create zkpay --instance=zkpay-pg18 --project="$PROJECT_ID"
   ```

4. Build the schema.

   ```bash
   gcloud run jobs execute zkpay-migrate --project="$PROJECT_ID" --region="$REGION" --wait
   ```

5. Start everything again and check it.

   ```bash
   gcloud run services update zkpay-api --project="$PROJECT_ID" --region="$REGION" --scaling=auto
   for pool in zkpay-monitor zkpay-worker; do
     gcloud beta run worker-pools update "$pool" --project="$PROJECT_ID" --region="$REGION" --scaling=1
   done
   gcloud run jobs execute zkpay-check-readiness --project="$PROJECT_ID" --region="$REGION" --wait
   curl -fsS https://api.zkpay.cc/readyz
   ```

6. Run `pnpm tf:plan`. It must show no change to the database or the pools. It may show the `scaling` block of `zkpay-api`, because `--scaling=0` clears the maximum instance count: run `pnpm tf:apply` to put it back.

Backups of the old data stay on the instance until they expire: 14 daily backups and 7 days of transaction logs. After the reset, do not roll `api` back to a release from before the schema edit.

## Switching Backend Cloud Provider

1. Replace `modules/gcp/*` in `live/main.tf` with the new provider's modules (e.g., `modules/aws/*` or `modules/hetzner/*`).
2. Wire the new origin load balancer IP into `module.cloudflare_edge.api_origin_ip`.
3. Pass `module.cloudflare_edge.cloudflare_ipv4_cidrs` and `cloudflare_ipv6_cidrs` into the new origin firewall/WAF and `module.cloudflare_edge.aop_ca_cert_pem` into its mTLS trust store.
4. `modules/cloudflare-edge/` requires **zero** resource edits.
