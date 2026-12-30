# Turbolay code graph

The CLI runs the existing parser, resolver and optional SCIP overlay in temporary
SQLite storage. It publishes files, symbols and directed edges to Turbolay with
parameterized Cypher over HTTP. No Spanner setup, credentials, local index or
source upload is needed. Symbols can contain docstrings and signatures, so treat
the database and MCP as private even though full source files aren't uploaded.

## Index and query

Use Node 24. Set `TURBOLAY_TOKEN` through your secret manager. Use a dedicated
graph and a unique stable `TURBOLAY_REPO` for each checkout you want to serve.
The graph and its write-capable cell must already exist.

```sh
npm ci
npm run build
export TURBOLAY_URL=https://turbolay.example.com
export TURBOLAY_REPO=team/service
export TURBOLAY_GRAPH=default TURBOLAY_NAMESPACE=default TURBOLAY_CELL=cell-0
node dist/bin/codegraph.js index /path/to/checkout
node dist/bin/codegraph.js status --json
node dist/bin/codegraph.js query handleRequest --limit 10
```

For a disposable local backend use `http://127.0.0.1:8443` and that node's token. The client posts to
`/v1/graphs/{graph}/query` with a bearer token and `X-Graph-Namespace`.

`index` and `sync` both rebuild a snapshot. Run one writer per repo, on a
complete checkout. Use the same `--scip` inputs on each build if required.
`CodeRepository.snapshot` selects the current `CodeFile` and `CodeSymbol`
nodes; `CODE_EDGE.kind` identifies each relationship. Each row's `details`
preserves the original metadata as JSON. Counts are checked before switching
the pointer. Failed or interrupted writes can leave unreferenced snapshots;
cleanup of the previous snapshot is best effort. This is not an incremental
mirror or an import of an existing Spanner database.

`TURBOLAY_URL` selects this command set instead of legacy Spanner routing.
The Spanner portal, registry, cross-repo tools and source browsing are not
part of this service. Re-index from source rather than running `setup`.

## Local DataFusion test

Build a current graph node with `server-runtime,datafusion-cypher-engine`.
Set `GRAPH_CYPHER_ENGINE=datafusion` **on the database process**, not the MCP.
Use a fresh local store, loopback listeners and a test token. The public v0.6.0
image's DataFusion implementation lacks required mutation support; its default
engine is not DataFusion.

After building this project, set `TURBOLAY_TOKEN` and run:

```sh
TEST_DATAFUSION_ADMIN=http://127.0.0.1:9090 TURBOLAY_URL=http://127.0.0.1:8443 \
  npx vitest run __tests__/turbolay-datafusion.test.ts
```

The test checks the effective engine in `/metrics`, starts a local HTTP MCP,
indexes a temporary checkout under a random repository ID, checks a call edge,
then replaces the graph. It leaves the final snapshot in the test store.

## MCP

Set `MCP_TOKEN` to a separate, random bearer secret for Streamable HTTP.
Leave `TURBOLAY_SOURCE` unset for read-only tools, ideally with a read-only DB
credential. Set it to an absolute, trusted checkout to enable `graph_index`;
any authenticated client can then replace that repo's graph. Clients cannot
choose a server path or submit arbitrary queries.

```sh
export TURBOLAY_SOURCE=/path/to/checkout
node dist/mcp/turbolay.js
```

Connect a native MCP client to `http://127.0.0.1:8080/mcp` with header
`Authorization: Bearer <MCP_TOKEN>`. Requests with browser origins are rejected.
The stateless POST transport exposes `graph_status`, `graph_search` (text),
`graph_neighbors` (symbol ID and direction `in` or `out`), and optionally
`graph_index`. Search and neighbor results are capped at 50. Local stdio clients
can instead run `node dist/bin/codegraph.js serve --mcp` with the Turbolay env.

From a second terminal with `MCP_TOKEN` set:

```sh
TEST_SYMBOL=handleRequest node scripts/test-turbolay-mcp.mjs --index
```

Omit `--index` to test an existing graph without writing. Set `MCP_URL` to
override the default local endpoint. Allow enough client and proxy timeout
for an entire index, or run the CLI as an offline writer.

## EC2

Use an instance with Docker and private network access to Turbolay. Build
from this checkout. Put the variables above, including both tokens, in a
mode-0600 env file outside the build context (plain `KEY=value`, no `export`).
Use `TURBOLAY_SOURCE=/source` inside the container. The mounted directory
must be readable by UID 1000. Keep port 8080 off the public security group.

```sh
docker build -t spannercg-mcp:v1 .
docker run -d --name spannercg-mcp --restart unless-stopped \
  --read-only --tmpfs /tmp --env-file /etc/spannercg.env \
  -v /srv/checkout:/source:ro -p 127.0.0.1:8080:8080 spannercg-mcp:v1
```

On your laptop, run `ssh -N -L 8080:127.0.0.1:8080 user@instance` and use
the local client instructions. Only the MCP token is needed on the laptop.

## Kubernetes

Push the image to your registry and edit [kustomization.yaml](../deploy/k8s/kustomization.yaml)
to select its tag, backend and repo. Provision `spannercg-source` as a PVC
containing that checkout at its root. For read-only serving remove the PVC
volume, its mount and `TURBOLAY_SOURCE`. Provide `spannercg-credentials` via
your cluster secret manager or a protected env file with only `TURBOLAY_TOKEN`
and `MCP_TOKEN`. Use the intended namespace consistently.

```sh
kubectl create secret generic spannercg-credentials --from-env-file=/secure/tokens.env
kubectl kustomize deploy/k8s
kubectl apply -k deploy/k8s
kubectl rollout status deployment/spannercg-mcp
kubectl port-forward service/spannercg-mcp 8080:8080
```

`/healthz` checks the process; `/readyz` queries the configured backend.
The Service is ClusterIP only. Keep it private; use TLS if connecting
outside a tunnel. Size scratch space and memory for the checkout. Restart
the deployment after rotating credentials.
