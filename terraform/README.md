# The infrastructure of zkpay

Terraform for Google Cloud and Cloudflare. One stack, `live/`, runs `zkpay.cc` for testnets and mainnets. Cloudflare has a module of its own that knows nothing about Google Cloud, so the backend can move to another cloud without a change there.

[Check a change](#checking-a-change) without any login, then [plan and apply it](#planning-applying-and-rolling-back) from the `app` repo with `pnpm tf:plan` and `pnpm tf:apply`. New versions of the backend need neither: a push to `main` queues a deploy.

## How the pieces connect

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
  HOOKS["Webhook endpoints"]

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
  WORKER -- "webhooks" --> HOOKS
  WORKER -- "OIDC push" --> DO
```

The module that creates each piece is in parentheses. How one module's outputs feed the next is in the `docs` repo, `09-operations.md` "Infrastructure as code".

## What is where

| Path | What it creates |
| --- | --- |
| `bootstrap/` | The encrypted and versioned bucket that holds the Terraform state. Applied once for each project |
| `modules/gcp/network/` | The VPC and its subnet, the private ranges of Postgres and Valkey, the firewall of the worker, and the public address of the API |
| `modules/gcp/kms-operator/` | The keys that sign (secp256k1 in an HSM for EVM chains and Sui, Ed25519 in software for Solana), the key that encrypts Cloud SQL, the request for enough signatures a second, and the right to sign, which only `worker` has |
| `modules/gcp/data/` | Cloud SQL with Postgres 18, Memorystore with Valkey 9.1, and the secrets. Both stores have a private address and ask for TLS and a login |
| `modules/gcp/compute/` | The registry of our images, where a tag never changes. Also the service `api`, the worker pools `monitor` and `worker`, and the jobs `migrate` and `check-readiness` |
| `modules/gcp/cloudbuild/` | The deploy. A push to `main` waits until a person approves it, and Google mails those who can. Then the image is built, scanned and pushed, the database is migrated, and `monitor` and `worker` get the new image. Once they report ready, `api` gets it too. If they don't, their old image comes back and `api` keeps its own |
| `modules/gcp/edge/` | The load balancer with its certificate. Two locks let in only Cloudflare: a list of its addresses, and mutual TLS. The access logs are kept for 90 days |
| `modules/gcp/observability/` | Uptime checks and alerts. Every alert that wakes somebody links its runbook |
| `modules/cloudflare-edge/` | DNS and TLS of the zone, the rate limit, the client certificate that the load balancer asks for, the Pages projects, the domain of the live-update Worker, the `www` redirect, and support mail |
| `live/` | All of it together, with the settings of `zkpay.cc` |

## Processes and network egress

`api`, `monitor` and `worker` run from one image. `worker` runs the sweeper and the relay in one process (`args = ["sweeper", "relay"]`) and stays at exactly one instance, because a second sweeper would only wait for the leases of the first.

Sweeper and relay can be split into two pools without a change to the code of the backend. The deploy scripts name their pools, so they have to learn the new one. The steps are in the `docs` repo, `09-operations.md` "Compute: Cloud Run".

What each service account may read or sign is in the `docs` repo, `09-operations.md` "Keys and secrets in operation".

All three use Direct VPC egress with `PRIVATE_RANGES_ONLY`. Cloud Run sends [RFC 1918, RFC 6598, `199.36.153.4/30` and `199.36.153.8/30`](https://docs.cloud.google.com/run/docs/configuring/vpc-connectors#egress-service) into the VPC and everything else [straight to the internet](https://docs.cloud.google.com/run/docs/securing/private-networking), so RPC calls, webhooks, Cloud KMS and Cloudflare pushes need no Cloud NAT. They leave from Google's shared, changing address pool. If an RPC provider or a webhook endpoint only lets in fixed addresses, that takes `ALL_TRAFFIC` and Cloud NAT with a static address.

Webhooks go to URLs that other people choose. The SSRF guard in `libs/http` keeps them away from private addresses, and the VPC firewall is the second layer: traffic tagged `worker` reaches TCP 5432 in the Private Services Access range (Cloud SQL) and TCP 6379 in the Cloud Run subnet (the Valkey PSC endpoints), and nothing else. The deny rule covers `0.0.0.0/0`, so switching the pool to `ALL_TRAFFIC` by mistake cuts its internet access instead of opening the VPC. The metadata server (`169.254.169.254`, also DNS) is [always reachable](https://docs.cloud.google.com/firewall/docs/firewalls#alwaysallowed) and a firewall rule cannot block it, so the SSRF guard is its only protection.

## Who changes what

| What | Changed by | Why |
| --- | --- | --- |
| Services, worker pools, jobs, their settings and rights, and the steps of a deploy | `pnpm tf:apply` | A commit in this repo cannot change how it gets deployed |
| Which image runs | Cloud Build, after an approval | Terraform ignores the image, so an apply never brings an old release back |
| DNS, TLS, the rate limit, Pages projects and mail | `pnpm tf:apply` | The load balancer lets in exactly the addresses that Cloudflare publishes |
| The pages and the live-update Worker | `pnpm deploy:all` in the `web` repo | Neither GitHub nor Google holds a login to Cloudflare |
| The values of secrets | `gcloud secrets versions add` | Nothing secret is in git or in the Terraform state |

## Checking a change

```bash
terraform fmt -check -recursive

for dir in bootstrap live; do
  terraform -chdir="$dir" init -backend=false
  terraform -chdir="$dir" validate
done

terraform -chdir=live test
```

`terraform test` plans the modules against mocked providers. It needs no credentials and no state.

## Pointing at another project or domain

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

## Support mail

Cloudflare forwards `support@<root_domain>` and `security@<root_domain>` to `support_inbox`. **It rejects mail to every other address on the domain**, so move what else is in use there first, such as the addresses of alerts and logins.

It takes two applies, because Cloudflare only forwards to an inbox whose owner agreed:

1. Set `support_inbox` in `live/live.tfvars`, which is not in git, and apply. Cloudflare mails that inbox a link. Open it.
2. Move the domain over:
   - Delete the MX records of the old mail provider, because Cloudflare refuses while they exist, and its SPF record, because Cloudflare adds its own only if there is none.
   - If the domain has a DMARC record, import it in the same apply, because other mail servers ignore both if there are two. [Homepage](#homepage) shows how, and the target is `module.cloudflare_edge.cloudflare_dns_record.dmarc[0]`.
   - Set `manage_support_mail = true` and apply right away. The apply stops before it changes any record if the inbox has not agreed yet.
   - Keep the old mailbox open for a day and look in both, because senders use the old records until those expire.

If the second apply fails, the domain gets no mail until the old records are back. Delete `live/import.tf`, set the flag back to `false`, apply, and create the old records again before you look for the cause.

A new inbox works the same way: change `support_inbox`, apply, open the link, apply again. Until then mail goes to the old one.

The DMARC record then tells other mail servers to refuse mail that only claims to come from the domain. Anything besides Cloudflare that sends as the domain has to sign its mail with a DKIM key of the domain first, or that mail is refused too. `dmarc_report_address` gets the reports of those mail servers. Use the one that Cloudflare shows under Email > DMARC Management, because an address outside the domain gets none until its own domain agrees in DNS, and Cloudflare's does. Turn that page on before step 2, because it adds a DMARC record or changes the one that is there.

To go back, set `manage_support_mail = false`, apply, and create the old MX, SPF and DMARC records again. Terraform does not notice when somebody turns Email Routing off in the dashboard.

Replies go out through Cloudflare too. In your mail program, add `support@<root_domain>` as a sender with this server:

| Setting | Value |
| --- | --- |
| Server and port | `smtp.mx.cloudflare.net`, 465, SSL/TLS |
| User name | `api_token` |
| Password | An API token that can only do "Email Sending: Edit" |

Without the Workers Paid plan, Cloudflare sends only to addresses that are confirmed in the account.

## Signing quota

Cloud KMS counts tokens per minute, and a signature with one of our HSM keys takes [4,500](https://docs.cloud.google.com/kms/quotas). A new project gets 3,000,000, which is 11 signatures a second for all webhooks, EVM sweeps and Sui sweeps together. `modules/gcp/kms-operator/` asks for 50 a second.

`quota_contact_email` has to be a Google account that may change quotas in the project, or Google refuses the request. Google decides after the apply and writes to that address. This shows what we asked for, what it granted, and `True` until it has decided:

```bash
gcloud quotas preferences list --project="$PROJECT_ID" --format='value(quotaConfig.preferredValue, quotaConfig.grantedValue, reconciling)'
```

Nothing is lost while the quota is too small. Google lets more through as long as it has room, and what gets no signature is tried again seconds later.

## Database logins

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

## Creating or replacing a workload

`bootstrap_app_image_tag` has no default. Terraform uses it only when it creates or replaces a service, pool or job, and `ignore_changes` leaves running workloads alone. `pnpm tf:plan` and `pnpm tf:apply` set it to the release `zkpay-monitor` runs now. For another release, or before that pool exists, set `TF_VAR_bootstrap_app_image_tag` to one that is in Artifact Registry and supports every role in the config. A value in `live/live.tfvars` is ignored.

## Planning, applying and rolling back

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

To undo a Terraform change, revert its commit and apply. To go back to an earlier release, run `pnpm rollback:live <tag>`, which skips the migrations. These releases cannot come back:

- One from before a network was opened or moved to a new contract. It does not know the network or the contract, so payments there would be missed or not forwarded. Close the network with `issuance_closed_networks` instead.
- One from before the last edit of `CoreV2Schema`, once the database was reset ([Resetting the testnet database](#resetting-the-testnet-database)).
- One from before `v2.0.20261226-8aea982cfb3e-6220ff`. It reads its networks from two variables that Terraform no longer sets, so it serves none and still reports that it is healthy.

## RPC providers and their keys

`live/rpc-config.json` lists the providers per network that `api`, `monitor` and `worker` use. It is committed, so it never holds a key. A provider that needs one names a variable: `"auth": "SOLANA_GRPC_AUTH"`. Terraform then creates the secret `zkpay-solana-grpc-auth`, lets those three accounts read it, and sets the variable on their workloads. Every network that is open in `@zkpay/registry` has to be in the file, or a test fails and no process starts. Every network in the file needs a provider and a daily gas cap, or the plan fails.

A workload cannot start on a secret without a value, so a new key takes three steps: create the secret, store its value, apply the rest. The value is one header line, `<header>: <key>`. Paste it when `gcloud` waits for input, then press Ctrl-D.

```bash
source scripts/gcp-login.sh
pnpm tf:apply -target=module.gcp_data
gcloud secrets versions add zkpay-solana-grpc-auth --project="$PROJECT_ID" --data-file=-
pnpm tf:apply
```

To replace a provider that has a key, add the new one first and remove the old one in a later apply. The first step above would delete the old secret while the workloads still use it. A new version of an existing secret takes effect when the workloads restart.

## Resetting the testnet database

Set the project and region first, from the `app` repo, and check the line it prints, because step 3 deletes a database:

```bash
source scripts/gcp-login.sh
```

Run this before you approve the deploy of a release that edits `CoreV2Schema` in place. The migration table already lists that migration, so `migrate` skips it on the existing database, and only an empty one gets the new schema. On the old schema the new `worker` never gets ready, so the rollout puts the old `monitor` and `worker` back and never updates `api`.

**Never run this once a mainnet is open.** It permanently deletes every account, API key, webhook endpoint and payment. No money moves, but a deposit that is not forwarded yet is never found or forwarded again, even if its payment id is registered again, because the monitor only looks forward. Have everything that matters forwarded first. `api`, `monitor` and `worker` are down from step 1 until step 5 is done.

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

4. Start everything again. No process gets ready before the schema exists, which is fine until the next step.

   ```bash
   gcloud run services update zkpay-api --project="$PROJECT_ID" --region="$REGION" --scaling=auto
   for pool in zkpay-monitor zkpay-worker; do
     gcloud beta run worker-pools update "$pool" --project="$PROJECT_ID" --region="$REGION" --scaling=1
   done
   ```

5. Approve the build of the new release. Its rollout runs `migrate` before it changes anything else, and checks that every process is ready. Without a new release, build the schema with the running one and check it yourself:

   ```bash
   gcloud run jobs execute zkpay-migrate --project="$PROJECT_ID" --region="$REGION" --wait
   gcloud run jobs execute zkpay-check-readiness --project="$PROJECT_ID" --region="$REGION" --wait
   curl -fsS https://api.zkpay.cc/readyz
   ```

6. Run `pnpm tf:plan`. It must show no change to the database or the pools. It may show the `scaling` block of `zkpay-api`, because `--scaling=0` clears the maximum instance count: run `pnpm tf:apply` to put it back.

Backups of the old data stay on the instance until they expire: 14 daily backups and 7 days of transaction logs. After the reset, do not roll `api` back to a release from before the schema edit.

## Moving the backend to another cloud

1. Write the modules for the new cloud, and use them in `live/main.tf` in place of `modules/gcp/*`.
2. Give `module.cloudflare_edge` the address of the new load balancer as `api_origin_ip`.
3. Let the new load balancer accept only the addresses in `module.cloudflare_edge.cloudflare_ipv4_cidrs` and `cloudflare_ipv6_cidrs`, and only clients with a certificate from `module.cloudflare_edge.aop_ca_cert_pem`.

`modules/cloudflare-edge/` stays as it is. Cloud KMS keys cannot be exported, so the move also needs new operator keys.
