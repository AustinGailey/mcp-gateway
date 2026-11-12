# Threat model

What the gateway protects, from whom, how, and where it stops. Written to be checked against the code: each mitigation names where it lives, and most have a test.

## What is being protected

| Asset | Why it matters |
|---|---|
| The tools behind the gateway | They read and change real systems (records, invoices, infrastructure) |
| Upstream credentials | Whoever holds them can call upstreams directly, with no policy and no log |
| The request log and ledger | They are the record of who did what and what it cost |
| The policy | It decides who may do what |

## Trust boundaries

```mermaid
flowchart LR
    C["Caller<br/>(untrusted until verified)"] -->|"1"| G["Gateway"]
    I["Identity provider<br/>(trusted for identity)"] -.->|"2"| G
    G -->|"3"| U["Upstream MCP servers<br/>(trusted to run tools,<br/>not trusted for content)"]
    G -->|"4"| S["Log and ledger storage"]
```

1. **Caller to gateway.** Everything arriving here is untrusted: the token, the tool name, the arguments, the headers.
2. **Identity provider to gateway.** The gateway believes what a correctly signed token from the configured issuer says about a caller, and nothing else.
3. **Gateway to upstream.** Upstreams are operator-configured and trusted to execute tools. What they *return* (tool descriptions, results) is content and reaches the model.
4. **Gateway to storage.** Local disk. Anyone with access to the volume can read and alter it.

## Threats and what is done about them

### Identity

| Threat | Mitigation | Where |
|---|---|---|
| No token, or a made-up one | Every `/mcp` and `/reports` request is authenticated before anything else runs; `401` otherwise. The MCP handler also refuses to build a server without a verified identity | `gateway.ts`; tests in `auth.test.ts` |
| Forged token (signed with another key) | Signature checked against the issuer's published keys | `auth.ts` |
| `alg: none`, or HS256 signed with the public key (algorithm confusion) | Only asymmetric algorithms are accepted | `auth.ts`, `ALLOWED_ALGORITHMS` |
| Token issued for a different service, replayed here | `aud` must equal `OIDC_AUDIENCE` | `auth.ts` |
| Token from a different issuer | `iss` must equal `OIDC_ISSUER` exactly | `auth.ts` |
| Expired token | `exp` required and enforced (5 s clock tolerance) | `auth.ts` |
| A rogue server answering discovery | The discovery document's `issuer` must match the configured one | `auth.ts`, `resolveJwksUri` |
| Stolen valid token | **Partly.** Limited by token lifetime and audience. Tokens are bearer tokens; there is no sender-constraining (DPoP, mTLS) and no revocation check. Use short lifetimes at the issuer |
| Group membership changed after the token was issued | **Not covered** until the token expires. Same answer: short lifetimes |

### Authorization

| Threat | Mitigation | Where |
|---|---|---|
| Calling a tool the caller's department should not have | Default-deny policy checked on every `tools/call`, before the upstream is contacted. Tests assert the upstream was never reached | `policy.ts`, `gateway.ts` |
| Calling a hidden tool by guessing its name | `tools/list` filtering is a convenience; `tools/call` enforces independently | `gateway.ts` |
| Mapping out tools you cannot see | Forbidden and nonexistent tools get the identical error | `gateway.ts`, `REFUSAL` |
| Accumulating access through several group memberships | Deny rules win across all held roles | `policy.ts` |
| One upstream impersonating another's tool | Tool names are prefixed with the upstream name; the prefix decides routing and policy | `upstreams.ts` |
| Reading other people's usage | Report endpoints require a role with `reports: true`; they are `GET`-only | `gateway.ts` |
| Going around the gateway to an upstream | The upstream requires a credential only the gateway holds, and (on Kubernetes) a NetworkPolicy admits only gateway pods. Both are needed: the credential alone leaks, the network rule alone is one misconfiguration from open | `config/gateway.yaml`, `deploy/k8s/dev/network-policy.yaml` |
| The caller's token being replayed to an upstream (token passthrough, confused deputy) | The gateway never forwards the caller's token. It calls upstreams as itself | `upstreams.ts` |

### Input handling

| Threat | Mitigation | Where |
|---|---|---|
| Oversized request bodies | 1 MiB limit, `413` | `http.ts` |
| A slow or hung upstream holding requests open | Per-upstream timeout (default 30 s); a failed upstream is dropped from `tools/list` instead of failing it | `upstreams.ts` |
| SQL injection through report parameters or log fields | All SQL uses bound parameters; `group_by` is checked against a fixed list; dates must match `YYYY-MM-DD` | `audit.ts`, `gateway.ts` |
| An environment variable altering the policy's structure | The config is parsed as YAML first and variables are substituted into string values only | `config.ts` |
| Typos silently widening or dropping policy | Unknown config keys and rules naming an unknown upstream stop startup | `config.ts` |
| A web page in a user's browser calling the gateway | Requests carrying an `Origin` that is not in `ALLOWED_ORIGINS` are refused. No cookies are used, so there is no ambient credential to ride on | `gateway.ts` |

### Logging

| Threat | Mitigation | Where |
|---|---|---|
| Sensitive data ending up in logs | Arguments and results are never logged, only argument size | `gateway.ts`; test asserts payloads are absent from the file |
| An action leaving no record | If the log write fails, the call fails | `gateway.ts`, `record` |
| A caller denying they made a call | Each entry carries the token's subject, client id, time, request id and trace id |
| Someone with disk access editing the log | **Not covered.** The log is ordinary files. Ship `requests.jsonl` to append-only storage if this matters |

## Not covered

These are real risks for any MCP deployment. The gateway does not address them, and using it should not suggest otherwise.

- **Prompt injection through tool output.** A tool result is text that the model reads. If a tool returns attacker-controlled content (a web page, a ticket, an email), that content can instruct the model. The gateway forwards results unchanged. Policy limits the damage, because an injected instruction can only reach tools the caller already has, which is the main reason to scope roles tightly.
- **Tool description poisoning and rug pulls.** Tool descriptions come from upstreams and are passed through. A compromised upstream can change a description to manipulate the model. The gateway does not pin or review descriptions.
- **A compromised upstream.** It runs the tools; it can do anything those tools can do.
- **Denial of service and cost runaway.** There is no rate limiting or spending cap. The ledger shows the spend after the fact.
- **Transport encryption.** The gateway speaks plain HTTP and expects TLS to be terminated in front of it (ingress, load balancer, service mesh). The same applies between the gateway and upstreams.
- **Protocol surface beyond tools.** Resources, prompts, sampling and elicitation are not proxied, so they are also not policed. Do not route them around the gateway.
- **The development issuer.** It authenticates nobody. It is for local runs only.

## Operating it safely

- Terminate TLS in front of the gateway and set `PUBLIC_URL` to the HTTPS address.
- Keep access-token lifetimes short at the issuer (an hour or less).
- Put only the groups you use in the token's groups claim.
- Store upstream credentials in a secret manager and inject them as environment variables; rotate them.
- Start roles narrow. `tools: ["*"]` on a server means every tool it ever adds.
- Ship `requests.jsonl` off the machine.
- Review the policy file like code: it is the access control.
