# Running on Kubernetes (kind walkthrough)

This runs the gateway, the development issuer and two sample upstreams on a local [kind](https://kind.sigs.k8s.io) cluster. It takes about three minutes.

Needs Docker, `kind` and `kubectl`.

## 1. Build the image and create a cluster

```bash
docker build -t mcp-gateway:dev .
kind create cluster --name mcp-gateway
kind load docker-image mcp-gateway:dev --name mcp-gateway
```

`kind create cluster` switches your kubectl context to `kind-mcp-gateway`.

## 2. Deploy

```bash
kubectl apply -k deploy/k8s/dev
kubectl -n mcp-gateway rollout status deploy/gateway
kubectl -n mcp-gateway get pods
```

You should see four pods running: `gateway`, `issuer`, `upstream-ops`, `upstream-finance`.

## 3. Run the demo inside the cluster

```bash
kubectl apply -f deploy/k8s/dev/demo-job.yaml
kubectl -n mcp-gateway logs -f job/demo
```

It makes one allowed call and one denied call, then prints the request log and the usage ledger.

## 4. Reach it from your machine

```bash
kubectl -n mcp-gateway port-forward svc/gateway 8080:8080 &
kubectl -n mcp-gateway port-forward svc/issuer 4002:4002 &

TOKEN=$(curl -s -X POST localhost:4002/token -d grant_type=password -d username=carol | jq -r .access_token)
curl -s "localhost:8080/reports/usage?group_by=department" -H "authorization: Bearer $TOKEN" | jq
```

## 5. Check that upstreams cannot be reached around the gateway

The `dev` overlay includes a NetworkPolicy that lets only gateway pods reach the upstreams. From any other pod the connection times out:

```bash
kubectl -n mcp-gateway exec deploy/issuer -- node -e \
  "fetch('http://upstream-ops:4001/healthz',{signal:AbortSignal.timeout(4000)}).then(r=>console.log('reached',r.status),e=>console.log('blocked:',e.name))"
# blocked: TimeoutError

kubectl -n mcp-gateway exec deploy/gateway -- node -e \
  "fetch('http://upstream-ops:4001/healthz').then(r=>console.log('reached',r.status))"
# reached 200
```

## 6. Clean up

```bash
kind delete cluster --name mcp-gateway
```

## What the manifests do

`deploy/k8s/base` is the gateway on its own:

- A Deployment with one replica and `Recreate` strategy, because the log and ledger are in SQLite on a single volume.
- A 1 Gi PersistentVolumeClaim mounted at `/data`. The log and ledger survive pod restarts.
- The policy as a ConfigMap mounted at `/etc/mcp-gateway/gateway.yaml`.
- Runs as a non-root user with a read-only root filesystem, no capabilities, no service-account token, and the `RuntimeDefault` seccomp profile. The namespace enforces the `restricted` Pod Security Standard.
- Readiness and liveness probes on `/healthz`.

It expects an overlay to supply two things: a ConfigMap named `gateway-env` (issuer, audience, public URL, upstream URLs) and a Secret named `gateway-upstream-credentials`.

`deploy/k8s/dev` supplies those with placeholder values and adds the development issuer, the sample upstreams and the NetworkPolicy.

## Towards production

Write your own overlay next to `dev`:

- `gateway-env` with your real issuer (`OIDC_ISSUER`, `OIDC_AUDIENCE`), the gateway's public HTTPS URL, and your upstream URLs. Leave `OIDC_JWKS_URI` out so keys come from discovery.
- `gateway-upstream-credentials` from your secret manager (External Secrets, Sealed Secrets, CSI driver), not a plain manifest.
- An Ingress or Gateway that terminates TLS in front of the `gateway` Service.
- A NetworkPolicy like the one in `dev`, selecting your real upstream pods.
- `OTEL_EXPORTER_OTLP_ENDPOINT` in `gateway-env` pointing at your collector.
- An image from your registry in place of `mcp-gateway:dev`.
- Do not include `dev-stack.yaml`.
