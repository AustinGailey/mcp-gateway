# mcp-gateway

A secure gateway for [Model Context Protocol](https://modelcontextprotocol.io) servers.

![Terminal output of the demo: an allowed tool call, a denied one, the request log and the usage ledger](docs/hero.png)

*Output of `npm run demo` on a laptop, steps 1 to 8: the gateway, the development issuer and two sample upstreams in one process. Text captured from the run and rendered as an image; nothing typed in by hand.*

## What it does

Put it in front of one or more MCP servers and every tool call has to pass through it. The gateway:

1. **Checks who is calling.** Callers log in with your identity provider (Okta or any other OpenID Connect issuer). The gateway validates the access token on every request.
2. **Checks what they may use.** A YAML policy maps identity-provider groups to the servers and tools each department may call. `tools/list` shows a caller only their tools; `tools/call` refuses the rest.
3. **Writes down what happened.** One structured log entry per request: who, role, tool, latency, outcome.
4. **Keeps a usage and cost ledger** per user and per department, with a small read-only report endpoint.
5. **Emits an OpenTelemetry trace** for every tool call, to any OTLP collector.

It is a reference implementation: small enough to read in an afternoon (about 1,200 lines of TypeScript for the gateway itself), with tests, and honest about what it leaves out. See [Limits](#limits).

## Architecture

```mermaid
flowchart LR
    subgraph clients["MCP clients"]
        A["AI assistant or agent<br/>(user logged in via SSO)"]
    end

    IdP["OIDC issuer<br/>(Okta, or the dev issuer)"]

    subgraph gw["mcp-gateway"]
        direction TB
        AUTH["1. Validate token<br/>signature, issuer, audience, expiry"]
        RBAC["2. Policy check<br/>groups → roles → servers and tools"]
        PROXY["3. Forward the call<br/>with the gateway's own credential"]
        AUDIT["4. Record<br/>request log + usage ledger"]
        AUTH --> RBAC --> PROXY --> AUDIT
    end

    subgraph ups["Upstream MCP servers"]
        U1["ops"]
        U2["finance"]
    end

    STORE[("SQLite + JSONL<br/>requests, ledger")]
    OTEL["OTLP collector<br/>(Jaeger, Tempo, ...)"]
    REPORT["GET /reports/usage<br/>GET /reports/requests"]

    A -- "login" --> IdP
    A -- "Streamable HTTP + Bearer token" --> AUTH
    AUTH -. "fetch signing keys (JWKS)" .-> IdP
    PROXY -- "Streamable HTTP" --> U1
    PROXY -- "Streamable HTTP" --> U2
    AUDIT --> STORE
    STORE --> REPORT
    gw -. "one span per tool call" .-> OTEL
```

The gateway is a stateless MCP server on the outside and an MCP client on the inside. Each request builds a fresh server instance bound to one verified caller, so nothing about one caller can leak into another's request. Tools are exposed as `<upstream>__<tool>` (for example `finance__get_invoice`), which also means two upstreams can never shadow each other's tool names.

Built on v2 of the official [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) (`@modelcontextprotocol/server` and `/client`). It serves clients on the 2026-07-28 protocol revision and on the 2025 revisions, and talks to upstreams on either.

## Quick start

Needs Docker. Nothing else: no identity-provider account, no Node on the host.

```bash
git clone https://github.com/AustinGailey/mcp-gateway.git && cd mcp-gateway
docker compose up --build -d
docker compose run --rm demo
```

That starts the gateway, a development OIDC issuer, two sample upstream MCP servers and Jaeger, then runs a scripted demo. Three users exist: `alice` (Engineering), `bob` (Finance) and `carol` (Platform, may read reports).

```text
1. No token
   POST /mcp -> 401
   WWW-Authenticate: Bearer error="invalid_token", ... resource_metadata="http://localhost:8080/.well-known/oauth-protected-resource/mcp"

2. alice (Engineering) logs in and lists tools
   sees: ops__echo, ops__get_weather, ops__summarize

3. ALLOWED: alice calls ops__summarize
   result: [{"type":"text","text":"The gateway checks who is calling, ..."}]

4. bob (Finance) logs in and lists tools
   sees: ops__summarize, finance__list_invoices, finance__get_invoice

5. DENIED: bob calls ops__delete_record
   refused: Tool not found or not permitted

7. Request log
   user   department   roles            method      tool                outcome  latencyMs  costUsd
   alice  Engineering  engineer         tools/list  -                   allowed  34.84
   alice  Engineering  engineer         tools/call  ops__summarize      allowed  7.04       0.00139
   bob    Finance      finance-analyst  tools/list  -                   allowed  0.18
   bob    Finance      finance-analyst  tools/call  ops__delete_record  denied   0.09

8. Usage ledger by department
   key          calls  allowed  denied  errors  inputTokens  outputTokens  costUsd
   Engineering  1      1        0       0       35           19            0.00139
   Finance      1      0        1       0       0            0             0
```

Then look around:

```bash
# The raw log, one JSON object per line
docker compose exec gateway tail -n 5 /data/requests.jsonl

# The report endpoint, as carol
TOKEN=$(curl -s -X POST localhost:4002/token -d grant_type=password -d username=carol | jq -r .access_token)
curl -s "localhost:8080/reports/usage?group_by=user" -H "authorization: Bearer $TOKEN" | jq
```

Traces are in Jaeger at <http://localhost:16686> (service `mcp-gateway`). Stop everything with `docker compose down -v`.

### Without Docker

Needs Node 22.13 or newer.

```bash
npm install
npm test        # 55 tests
npm run demo    # the same demo, everything in one process on ephemeral ports
```

## How access is decided

Policy lives in [`config/gateway.yaml`](config/gateway.yaml):

```yaml
roles:
  - name: engineer
    groups: [engineering]          # IdP groups that grant this role
    allow:
      - server: ops
        tools: ["*"]
    deny:
      - server: ops
        tools: [delete_record]

  - name: finance-analyst
    groups: [finance]
    allow:
      - server: finance
        tools: [list_invoices, get_invoice]
      - server: ops
        tools: [summarize]

  - name: platform-admin
    groups: [platform-admins]
    reports: true                  # may read /reports/*
    allow:
      - server: "*"
        tools: ["*"]
```

The rules:

- **Default deny.** A caller whose groups match no role sees no tools and can call none.
- A caller holds every role whose `groups` contains one of the groups in their token.
- A call goes through when some held role allows it **and no held role denies it**. Deny wins, whichever role it comes from.
- `*` in a server or tool name matches any run of characters.
- A forbidden tool and a tool that does not exist get the same answer, `Tool not found or not permitted`, so a caller cannot probe for tools they cannot see. The log records which it was.

The policy is read at startup. Changing it means restarting the gateway.

## The request log

Every request is written twice: to `requests.jsonl` (append-only, easy to ship to a log pipeline) and to the `requests` table in SQLite.

```json
{"ts":"2026-11-12T18:49:37.712Z","requestId":"ccf450df-…","traceId":"ba6997402b85…","user":"bob","email":"bob@example.com","department":"Finance","roles":["finance-analyst"],"clientId":"dev-client","method":"tools/call","server":"ops","tool":"delete_record","outcome":"denied","reason":"no allow rule matches","latencyMs":0.09,"argBytes":11}
```

`outcome` is one of `allowed`, `denied`, `not_found`, `tool_error`, `upstream_error`, `unauthenticated`.

Tool **arguments and results are never logged**, only the size of the arguments. They are where the sensitive data is, and a log is the wrong place to keep it. `traceId` links each line to its trace.

If the log cannot be written, the call fails. An action that cannot be recorded does not get an answer.

## The usage and cost ledger

Each tool call also updates the `ledger` table: one row per day, user, department, upstream and tool, counting calls, denials, errors, tokens and cost.

Cost comes from the `pricing` section of the config:

```yaml
pricing:
  default: { perCallUsd: 0 }
  tools:
    ops__summarize: { perCallUsd: 0.001, inputPer1kTokensUsd: 0.003, outputPer1kTokensUsd: 0.015 }
    finance__*:     { perCallUsd: 0.0005 }
```

A tool that itself calls a paid model can report what it used in its result, under `_meta["dev.mcp-gateway/usage"]` as `{ inputTokens, outputTokens }` or a measured `{ costUsd }`. The sample `summarize` tool does this. Without it, only the flat per-call price applies.

Reports, for roles with `reports: true`:

| Endpoint | Returns |
|---|---|
| `GET /reports/usage?group_by=department\|user\|tool&since=YYYY-MM-DD&until=YYYY-MM-DD` | Ledger totals per group, plus overall totals |
| `GET /reports/requests?limit=50` | Most recent request-log rows |

**What this ledger is and is not.** It attributes the cost of *tool calls* to people and departments. It does not see the tokens your assistants spend talking to a model provider; that spend is reported by the provider's usage API or an LLM proxy. The two join on user and department, which is why the ledger is keyed that way.

## Traces

Set the standard OpenTelemetry variables and every tool call becomes a span:

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://collector:4318   # OTLP over HTTP
OTEL_EXPORTER_OTLP_HEADERS=authorization=Bearer%20…  # optional
OTEL_SERVICE_NAME=mcp-gateway
```

With no endpoint set, tracing is off. Spans are named `tools/call <tool>` and carry `mcp.method.name`, `gen_ai.tool.name`, `enduser.id`, `gateway.department`, `gateway.roles`, `gateway.upstream`, `gateway.outcome` and `gateway.cost_usd`. A denied or failed call is an error span. An incoming W3C `traceparent` header is honoured, and the trace context is passed on to the upstream in the request's `_meta`.

## Using a real identity provider

The gateway is an OAuth 2.0 resource server. It needs three facts about your issuer:

| Variable | Meaning |
|---|---|
| `OIDC_ISSUER` | Issuer URL, exactly as it appears in the token's `iss` |
| `OIDC_AUDIENCE` | Audience the token must carry |
| `OIDC_GROUPS_CLAIM` | Claim holding the caller's groups (default `groups`) |
| `OIDC_DEPARTMENT_CLAIM` | Claim holding the department (default `department`; falls back to the first group) |
| `OIDC_JWKS_URI` | Optional. Skip discovery and fetch keys from here |

For **Okta**, use a custom authorization server:

```bash
OIDC_ISSUER=https://<your-org>.okta.com/oauth2/<authorization-server-id>
OIDC_AUDIENCE=api://mcp-gateway        # the audience set on that authorization server
OIDC_GROUPS_CLAIM=groups               # add a "groups" claim to the access token, filtered to the groups you use
```

Okta's `scp` (scopes) and `cid` (client id) claims are read as well as the standard `scope` and `azp`.

Signing keys are found through the issuer's discovery document and cached. Only asymmetric algorithms are accepted. On a `401` the gateway answers with a `WWW-Authenticate` header pointing at `/.well-known/oauth-protected-resource/mcp` ([RFC 9728](https://datatracker.ietf.org/doc/html/rfc9728)), which names the issuer, so an MCP client that supports OAuth can find where to log in.

> This has been tested against the bundled development issuer, including discovery and the authorization-code + PKCE flow, and with Okta-shaped tokens in unit tests. It has not been run against a live Okta tenant.

### The development issuer

`src/dev/issuer.ts` is a mock issuer so everything runs with no account. It signs real RS256 tokens and serves real discovery and JWKS documents, so the gateway validates its tokens exactly as it would Okta's. It checks no password: anyone who can reach it can log in as any user in `config/dev-users.yaml`. **Never deploy it.**

## Configuration reference

| Variable | Default | |
|---|---|---|
| `PORT` | `8080` | |
| `PUBLIC_URL` | `http://localhost:$PORT` | URL clients use to reach the gateway |
| `GATEWAY_CONFIG` | `./config/gateway.yaml` | Upstreams, roles, pricing |
| `DATA_DIR` | `./data` | Holds `gateway.db` and `requests.jsonl` |
| `ALLOWED_ORIGINS` | none | Comma-separated browser origins allowed to call. Requests with any other `Origin` get `403` |
| `OIDC_*`, `OTEL_*` | | See above |

In `gateway.yaml`, `${VAR}` and `${VAR:-fallback}` are filled from the environment, which keeps upstream credentials out of the file. A referenced variable with no value and no fallback stops the gateway from starting.

## Kubernetes

Plain manifests with kustomize are in [`deploy/k8s`](deploy/k8s): `base` is the gateway, `dev` adds the development issuer, sample upstreams and a NetworkPolicy. A walkthrough on a local [kind](https://kind.sigs.k8s.io) cluster is in [docs/kubernetes.md](docs/kubernetes.md).

## Security

[docs/threat-model.md](docs/threat-model.md) covers what the gateway defends against, how, and what it does not.

## What is measured

Every figure in this README says how it was produced.

| Figure | How it was produced |
| --- | --- |
| **55 tests pass** | `npm test` in this repo on 2026-11-12 (macOS, Node 23.11). The tests cover policy decisions, token validation and end-to-end requests through real HTTP against the development issuer and the sample upstreams. No live identity provider is involved. |
| **About 1,200 lines of TypeScript for the gateway** | `wc -l src/*.ts` gives 1,201 on 2026-11-12. That leaves out `src/dev/` (sample upstream, development issuer, demo) and the tests. |
| **The rows in the picture above** (one allowed call, one denied call, the 401 and the 403) | One run of `npm run demo` on 2026-11-12. The log and ledger rows are what the gateway wrote during that run. |
| **`latencyMs` in those rows** | Single samples from that one run, everything in one process over loopback. They are not a benchmark. |
| **`costUsd` 0.00139, 35 input and 19 output tokens** | The sample `summarize` tool makes no model call. It reports token counts as characters divided by four, and the gateway prices them with the `pricing` section of `config/gateway.yaml`: 0.001 per call + 35 × 0.003/1k + 19 × 0.015/1k. |

Not measured: throughput, latency under load, and behaviour against a live identity provider (see the note under [Using a real identity provider](#using-a-real-identity-provider)).

## Limits

Stated plainly, so nobody has to find them the hard way:

- **Tools only.** Resources, prompts, sampling and elicitation are not proxied. Progress notifications from upstreams and `tools/list_changed` are not relayed; the tool list is cached for `toolCacheTtlSeconds`.
- **One replica.** The log and ledger are in SQLite on a local volume. For more than one replica, replace `AuditStore` (one small class) with a shared database.
- **No rate limiting or quotas.** The ledger tells you who spent what; it does not stop them.
- **Upstreams see the gateway, not the user.** The gateway calls upstreams with its own credential and never forwards the caller's token. An upstream that needs per-user authorization of its own needs a token-exchange step this does not have.
- **Policy reloads need a restart.**
- **The log is not tamper-evident.** Ship `requests.jsonl` somewhere append-only if you need that.
- Uses `node:sqlite`, which Node 22 still labels experimental.

## Project layout

```
src/
  gateway.ts     HTTP routes, MCP server per request, enforcement
  auth.ts        OIDC token validation
  policy.ts      role-based access decisions
  audit.ts       request log, usage ledger, pricing
  upstreams.ts   MCP clients to upstream servers
  telemetry.ts   OpenTelemetry setup
  config.ts      YAML config loading and validation
  http.ts        fetch-handler adapter for node:http
  dev/           sample upstream, development issuer, demo
test/            vitest: policy, auth, end-to-end through real HTTP
deploy/k8s/      kustomize manifests
docs/            threat model, Kubernetes walkthrough
```

## Part of a set

I build internal AI platforms. The other pieces:

- [mcp-gateway](https://github.com/AustinGailey/mcp-gateway): single sign-on, role-based tool access and an audit log for MCP servers
- [tokenwise](https://github.com/AustinGailey/tokenwise): LLM cost gateway with caching and a savings ledger
- [runway](https://github.com/AustinGailey/runway): planner that runs coding agents under a token budget
- [take-one-pipeline](https://github.com/AustinGailey/take-one-pipeline): multi-agent pipeline with independent QA gates
- [lodestar](https://github.com/AustinGailey/lodestar): reliability layer for agent-built software
- [claude-cost-engineering](https://github.com/AustinGailey/claude-cost-engineering): prompt caching as a team default

## License

[MIT](LICENSE)
