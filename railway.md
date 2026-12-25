# Railway Deployment Runbook

Everything needed to manage the Sybil proxy deployments on Railway and add new `spyN` instances.

> **Secrets are not stored in this repo** (it is public). The shared proxy API key (`PROXY_API_KEY`)
> for all deployments is stored in Railway service variables and mirrored in the local record file
> `/teamspace/studios/this_studio/spy1-4-deployments.json` (mode 600). Sybil cookies live in
> local `acc.json` (gitignored). Railway tokens are supplied by the user per task, used via `/tmp`,
> and deleted afterwards. Never commit tokens, cookies, or API keys.

## Current deployments

All services use the same `PROXY_API_KEY` (see local record file / Railway variables), source repo
`shinmentakezo07/spy` branch `main`, and env vars:

```
PROXY_API_KEY=<shared key>
PORT=8787
HOST=0.0.0.0
ACCOUNTS_FILE=/data/acc.json
```

Each service has a Railway volume mounted at `/data`; accounts are stored in `/data/acc.json`
and survive redeploys.

| Service | URL | Region / location | Account | Workspace | Project | Project ID | Env ID | Service ID | Volume ID (region) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| spy1 | https://spy1-production-f35e7d54.up.railway.app | us-east4-eqdc4a (Virginia, USA) | main | `3f03fcc9-37a0-4059-a543-e18ddc8d5c21` | spy1 | `9bc6e8f4-7261-4146-b34a-c97d95c5b17d` | `64fc6d58-bac1-45b6-b6fe-842ccfef8a34` | `fdd317f3-5167-4728-b671-9a77fa3b148c` | `68fe1b88-b9ef-417b-aad9-e3f0a243b506` (us-east4) |
| spy2 | https://spy2-production.up.railway.app | europe-west4-drams3a (Amsterdam, Netherlands) | second | `3f03fcc9-37a0-4059-a543-e18ddc8d5c21` | spy1 | `9bc6e8f4-7261-4146-b34a-c97d95c5b17d` | `64fc6d58-bac1-45b6-b6fe-842ccfef8a34` | `1692cd6d-4024-4a23-a093-d2d9d1501f46` | `c50e1847-8a85-41e5-b0ea-52f10fb0eaf3` (europe-west4) |
| spy3 | https://spy3-production.up.railway.app | asia-southeast1-eqsg3a (Singapore) | third | `3f03fcc9-37a0-4059-a543-e18ddc8d5c21` | spy1 | `9bc6e8f4-7261-4146-b34a-c97d95c5b17d` | `64fc6d58-bac1-45b6-b6fe-842ccfef8a34` | `22adb5bc-e60d-47dd-a948-c9a2f68bb48b` | `536a8ee8-b50b-4a3e-917d-b38ad712eb8f` (asia-southeast1) |
| spy4 | https://spy4-production.up.railway.app | us-west2 (California, USA) | fourth | `3f03fcc9-37a0-4059-a543-e18ddc8d5c21` | spy4 | `801134e7-c4a5-4715-b1ce-7c35871ed673` | `2c58c783-8f76-45b4-879a-c41c51aaff7d` | `018536e7-75d1-4c77-b7c4-6d5bc549725e` | `2d9b0cf8-d6b8-47c6-9aed-4c360ee43ef6` (us-west2) |
| spy5 | https://spy5-production.up.railway.app | us-east4-eqdc4a (Virginia, USA) | fifth | `3f03fcc9-37a0-4059-a543-e18ddc8d5c21` | spy4 | `801134e7-c4a5-4715-b1ce-7c35871ed673` | `2c58c783-8f76-45b4-879a-c41c51aaff7d` | `fb462b45-77f9-48f9-b074-008c40514036` | `8c209c1f-e5fa-400d-aa69-4151ca7dde59` (us-east4) |
| spy6 | https://spy6-production.up.railway.app | europe-west4-drams3a (Amsterdam, Netherlands) | sixth | `2aaafc65-9b03-4210-9051-02ce6995c750` | spy6 | `0d8696ca-debb-4d32-8504-486406ece39b` | `73fd369b-65ba-448d-b3a2-f0e665110ab7` | `365b8958-1779-4d2d-b9dd-2e92e89a8137` | `68818886-2c1f-4b09-9f6a-a5285801c125` (europe-west4) |
| spy7 | https://spy7-production.up.railway.app | asia-southeast1-eqsg3a (Singapore) | seventh | `2aaafc65-9b03-4210-9051-02ce6995c750` | spy6 | `0d8696ca-debb-4d32-8504-486406ece39b` | `73fd369b-65ba-448d-b3a2-f0e665110ab7` | `9c6cd0a2-efbd-453d-99c8-fc0597436183` | `bbf7c773-3dc9-484d-8646-629b5eb2137f` (asia-southeast1) |

Railway layout notes:
- Workspace `3f03fcc9-...` (first account): project `spy1` (services spy1/spy2/spy3) and project `spy4` (services spy4/spy5).
- Workspace `2aaafc65-...` (second account): project `spy6` (services spy6/spy7) and a separate project `merry-commitment` containing a user-owned service `spy` — **do not touch it**.
- The local record file `/teamspace/studios/this_studio/spy1-4-deployments.json` contains URLs, IDs, regions, volumes and the shared API key per service (no cookies).

Client usage (replace URL with any spyN URL):
```bash
# Claude Code / Anthropic clients
export ANTHROPIC_BASE_URL=https://spy7-production.up.railway.app
export ANTHROPIC_AUTH_TOKEN=<shared PROXY_API_KEY>

# OpenAI-compatible clients
export OPENAI_BASE_URL=https://spy7-production.up.railway.app/v1
export OPENAI_API_KEY=<shared PROXY_API_KEY>
```
Web UI: `https://<service>/` (dashboard) and `/accounts` (add/manage accounts, rotation quota). Enter the proxy API key in the key field when prompted.

## Local proxy

- Repo: `/teamspace/studios/this_studio/syi1`; run `npm start` → `http://127.0.0.1:8787` (Fastify, Node 22).
- Accounts persisted in local `acc.json` (gitignored, mode 600). Currently 7 accounts, all `ready`: `main`, `second`, `third`, `fourth`, `fifth`, `sixth`, `seventh` (map 1:1 to spy1..spy7).
- Rotation: each account serves `requestsPerAccount` consecutive requests (default 9), then rotates; configurable live on `/accounts` → Rotation or `PATCH /accounts/api/settings`.
- Dashboard: `/`; Accounts UI: `/accounts`; JSON: `/accounts/api`, `/dashboard/api`, `/health`.
- Local `.env` holds only `HOST`, `PORT`, `SYBIL_MODEL`; no cookie in `.env`.

Add an account locally (validates against sybil.com before saving):
```bash
curl -sS -X POST http://127.0.0.1:8787/accounts/api \
  -H 'content-type: application/json' \
  -d '{"label":"eighth","cookie":"__Host-sybil_did=<did>; __Host-sybilx-session=<session>; sybilx_tz=Asia%2FKatmandu"}'
```
Only `__Host-sybilx-session=<value>` is required; include the other two if provided. Response `201` with `account.status: "ready"` means valid. Duplicate cookies are rejected.

To read a stored account cookie for a deployment (e.g. to seed a new Railway service):
```bash
jq -r '.accounts[] | select(.label=="seventh") | .cookie' acc.json
```
Get a fresh cookie: sign in at sybil.com/chat → DevTools → Network → any sybil.com request → Request Headers → `cookie`.

## Railway CLI and API essentials

- Railway CLI is installed globally (`railway 5.91.2`, `@railway/cli`).
- Browser login: `railway login`; headless: `railway login --browserless` (prints sign-in link + code). Account tokens: https://railway.com/account/tokens.
- **Workspace tokens** (`rlwy_wksp_...`) are what the user supplies. They work against the Railway GraphQL API and with `RAILWAY_API_TOKEN=<token> railway api 'query {...}'`, but **not** for `railway link/list/up` (those call `me` and return Unauthorized). Use GraphQL for all provisioning; services deploy automatically from GitHub `main`.
- Token handling: write to `/tmp/rw_token_new` with `umask 077`, read in Python/curl, and `rm -f /tmp/rw_token*` when done. Never commit or echo it.
- GraphQL endpoint: `POST https://backboard.railway.com/graphql/v2`, header `Authorization: Bearer <token>`.
- **Cloudflare gotcha**: plain Python `urllib` without a User-Agent gets `HTTP 403 error code 1010`. Always send `User-Agent: railway-cli/5.91.2` (or use curl).
- `railway api` also works for one-off queries/mutations with `RAILWAY_API_TOKEN=... railway api '<graphql>' --compact` and `railway api describe <Type>` / `railway api search <field>`.

### Free-plan limits observed

- Max **2 projects per workspace**.
- Max **5 services per workspace** (total across projects).
- Max **3 volumes per project**.
- Max **1 project creation per 30 seconds** per workspace (returns "You are creating projects too quickly").
- Volume deletion is asynchronous/soft-deleted; a freshly deleted volume can still count toward the 3-volume limit briefly — retry `volumeCreate` after ~10s or wait.
- Only 4 non-deprecated regions: us-east4, europe-west4, asia-southeast1, us-west2. Railway CLI warns `railway.toml`/`railway.json` config-as-code is deprecated in favour of `.railway/railway.ts` (existing files work until 2027-01-01).

### Regions: service config vs volume region

| Desired location | `multiRegionConfig` key for `serviceInstanceUpdate` | Deployment region reported | `volumeCreate.region` value | Volume region reported |
| --- | --- | --- | --- | --- |
| Virginia, USA (US East) | `us-east4` | `us-east4-eqdc4a` | `iad` | `us-east4` |
| Amsterdam, Netherlands (EU West) | `europe-west4` | `europe-west4-drams3a` | `ams` | `europe-west4` |
| Singapore (Southeast Asia) | `asia-southeast1` | `asia-southeast1-eqsg3a` | `sin` | `asia-southeast1` |
| California, USA (US West) | `us-west2` | `us-west2` | `sfo` | `us-west2` |

Gotchas:
- `multiRegionConfig` must be passed as a GraphQL `JSON!` variable: `input: { multiRegionConfig: $config }` with `config = {"europe-west4": {"numReplicas": 1}}`. Inline object literal in the query fails to parse.
- `serviceInstance.region` always reads `null`; verify placement via `serviceInstance(...) { latestDeployment { status instances { region status } } }`.
- `us-west1` / `pdx` are deprecated; setting key `us-west1` once landed in `us-west2`. Prefer `us-west2`/`sfo` and verify the deployment instance region after deploy.
- Changing `multiRegionConfig` triggers a redeploy. After creating/replacing a volume, call `serviceInstanceRedeploy` so the new volume instance is attached; verify with the project volumes query (`volumeInstances.node.serviceId == serviceId` and region matches).
- Deployment region changes while the old volume is in another region: replace the volume (delete old, create new in target region, redeploy), then re-add the account.

### GraphQL operations

All mutations below take IDs from the deployment table / project query. Example helper pattern:
```python
def gql(query, variables=None):
    body = json.dumps({"query": query, "variables": variables or {}}).encode()
    req = urllib.request.Request(
        "https://backboard.railway.com/graphql/v2",
        data=body,
        headers={
            "Authorization": f"Bearer {TOKEN}",
            "Content-Type": "application/json",
            "User-Agent": "railway-cli/5.91.2",
        },
    )
    with urllib.request.urlopen(req, timeout=60) as r:
        out = json.loads(r.read().decode())
    if out.get("errors"):
        raise RuntimeError(out["errors"])
    return out["data"]
```

Discover workspace/projects:
```graphql
query { projects { edges { node {
  id name workspaceId
  environments { edges { node { id name } } }
  services { edges { node { id name } } }
  volumes { edges { node { id name } } }
} } } }
```

Create project (only if <2 projects; wait 31s between creations):
```graphql
mutation($name: String!, $workspaceId: String!) {
  projectCreate(input: { name: $name, workspaceId: $workspaceId }) {
    id name environments { edges { node { id name } } }
  }
}
```

Create service from GitHub (triggers build/deploy automatically):
```graphql
mutation($projectId: String!, $environmentId: String!, $name: String!, $repo: String!, $branch: String!) {
  serviceCreate(input: { projectId: $projectId, environmentId: $environmentId, name: $name,
                         source: { repo: $repo }, branch: $branch }) { id name }
}
```
Use `repo: "shinmentakezo07/spy"`, `branch: "main"`.

Set region:
```graphql
mutation($serviceId: String!, $environmentId: String!, $config: JSON!) {
  serviceInstanceUpdate(serviceId: $serviceId, environmentId: $environmentId,
                        input: { multiRegionConfig: $config })
}
```
Variables: `config = {"europe-west4": {"numReplicas": 1}}`.

Create volume:
```graphql
mutation($projectId: String!, $environmentId: String!, $serviceId: String!, $region: String!) {
  volumeCreate(input: { projectId: $projectId, environmentId: $environmentId,
                        serviceId: $serviceId, mountPath: "/data", region: $region }) { id name }
}
```

Set variables (triggers redeploy):
```graphql
mutation($projectId: String!, $environmentId: String!, $serviceId: String!, $variables: EnvironmentVariables!) {
  variableCollectionUpsert(input: { projectId: $projectId, environmentId: $environmentId,
                                    serviceId: $serviceId, variables: $variables })
}
```
Variables:
```json
{
  "PROXY_API_KEY": "<shared key from local record>",
  "PORT": "8787",
  "HOST": "0.0.0.0",
  "ACCOUNTS_FILE": "/data/acc.json"
}
```

Create domain:
```graphql
mutation($environmentId: String!, $serviceId: String!) {
  serviceDomainCreate(input: { environmentId: $environmentId, serviceId: $serviceId, targetPort: 8787 }) {
    id domain targetPort
  }
}
```
Expected domain: `https://<service>-production.up.railway.app` (random suffix if name taken).

Redeploy:
```graphql
mutation($environmentId: String!, $serviceId: String!) {
  serviceInstanceRedeploy(environmentId: $environmentId, serviceId: $serviceId)
}
```

Check deployment/region:
```graphql
query($serviceId: String!, $environmentId: String!) {
  serviceInstance(serviceId: $serviceId, environmentId: $environmentId) {
    latestDeployment { id status instances { region status } }
  }
}
```

Check volumes/instances:
```graphql
query($projectId: String!) {
  project(id: $projectId) {
    volumes { edges { node { id name volumeInstances { edges { node { region mountPath serviceId } } } } } }
  }
}
```

Other useful mutations: `projectUpdate(id, input: {name})`, `projectDelete(id)`, `volumeDelete(volumeId)`, `variableCollectionUpsert` (merge-updates; include all vars).

## Step-by-step: add an account and deploy spyN

1. **Add account locally** (validates cookie):
   ```bash
   curl -sS -X POST http://127.0.0.1:8787/accounts/api \
     -H 'content-type: application/json' \
     -d '{"label":"eighth","cookie":"__Host-sybilx-session=<value>"}'
   ```
   Confirm `account.status == "ready"` and note the label.
2. **Get workspace token from user**, save to `/tmp/rw_token_new` (chmod 600). Query `projects` to find workspace ID, current project/service/volume counts, and respect free-plan limits:
   - If service count is 5 → cannot add a service; user must upgrade or replace one.
   - If project has 3 volumes → use another project or replace/delete a volume.
   - If no project slot but <5 services, add the service to an existing project (service/domain name is independent of project name).
3. **Create service** in a project/environment with GitHub source `shinmentakezo07/spy@main`. Ensure repo `main` has latest `Dockerfile` + `railway.toml` before deploying.
4. **Set region** (`multiRegionConfig`), **create volume** in matching volume region (`mountPath: "/data"`), **upsert variables** (same shared `PROXY_API_KEY`, `PORT=8787`, `HOST=0.0.0.0`, `ACCOUNTS_FILE=/data/acc.json`), **create domain** with `targetPort: 8787`, then **redeploy**.
5. **Poll deployment** `serviceInstance.latestDeployment` until `status == "SUCCESS"` and `instances[0].region` is the expected cluster. Verify volume instance `region` + `serviceId` match.
6. **Wait for health**: `curl -i https://<domain>/health` → `200`.
7. **Add account to the deployment**:
   ```bash
   curl -sS -X POST https://<domain>/accounts/api \
     -H 'content-type: application/json' \
     -H 'authorization: Bearer <shared PROXY_API_KEY>' \
     -d '{"label":"eighth","cookie":"<cookie from local acc.json or user>"}'
   ```
   Expect `201` and `status: "ready"`.
8. **Verify**:
   - `GET /dashboard/api` without key → `401`; with key → `200` and account listed.
   - `POST /v1/chat/completions` with key → `200` content `OK`.
   - **Persistence proof**: call `serviceInstanceRedeploy`, wait `SUCCESS`, check `/dashboard/api` still lists the account (`ready`) and same region/volume.
9. **Record it**: add the service entry to `/teamspace/studios/this_studio/spy1-4-deployments.json` (IDs, URL, region, volume, account label, API key; mode 600). Update the table at the top of this file (no secrets).
10. **Clean up**: `rm -f /tmp/rw_token*`.

## Common failures / fixes

- `Free plan resource provision limit exceeded`:
  - `kind: projects` max 2 per workspace; `kind: services` max 5 per workspace; `kind: volumes` max 3 per project. Cannot bypass on free plan.
- `You can only have 3 volumes per project`: delete unused volume and/or wait for soft-delete; retry `volumeCreate`.
- `You are creating projects too quickly`: wait 31s between project creations.
- `Not Authorized` with workspace token: CLI `railway link/list/up` don't work with workspace tokens — use GraphQL or project/account token.
- `HTTP 403` code `1010` from GraphQL: add `User-Agent: railway-cli/5.91.2`.
- Service deployed in wrong region (e.g. `ams`): you set invalid/deprecated `multiRegionConfig` key; use the table above and verify `latestDeployment.instances.region`.
- Volume created in wrong region: use the volume region column above; volume must match the service region; replace the volume and redeploy if mismatched, then re-add the account.
- Account disappears after redeploy: volume not mounted/attached — verify volume `volumeInstances.serviceId == serviceId`, `mountPath == "/data"`, and `ACCOUNTS_FILE=/data/acc.json`; the account is stored in `/data/acc.json`.
- UI Validate/Delete fails with `Body cannot be empty when content-type is set to 'application/json'`: original UI bug fixed in `lib/accounts-ui.js` — bodyless requests must not send `content-type: application/json`.
- Local proxy unavailable: `cd /teamspace/studios/this_studio/syi1 && npm start` (requires `npm install` if `node_modules` missing).

## Repo files relevant to deployment

- `Dockerfile` — Node 22 Alpine, `npm ci --omit=dev`, `HOST=0.0.0.0`, default `PORT=8787`, `ACCOUNTS_FILE=/data/acc.json`, `/health` healthcheck, `CMD node server.js`.
- `.dockerignore` — excludes `.env`, `acc.json`, `.sybil-cookie`, `node_modules`, `.git`, tests, `sybil.com.har`.
- `railway.toml` — Dockerfile builder, `/health` healthcheck, restart on failure.
- `README.md` — app docs; `.env.example` — env vars.
- `lib/accounts.js` — account pool, rotation, volume-backed `acc.json` logic; `lib/accounts-ui.js` — `/accounts` UI; `lib/dashboard-ui.js` — `/` dashboard.
- `test/proxy.test.js` — run `npm test` (31 tests) before pushing code changes.
