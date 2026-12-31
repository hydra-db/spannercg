# HydraDB code graph

The CLI runs the existing parser, resolver and optional SCIP overlay in temporary
SQLite storage. It publishes files, symbols and directed edges to HydraDB with
parameterized Cypher over HTTP. No Spanner setup, credentials, local index or
source upload is needed. Symbols can contain docstrings and signatures, so treat
the database and MCP as private even though full source files aren't uploaded.

## Local quickstart with DataFusion

Use Node 24, npm, Bash, curl and OpenSSL. You need a current `graph-node`
binary built with DataFusion. The public v0.6.0 image is too old for these
queries. If building from a current graph engine source checkout, install
its native prerequisites first, then run from **that checkout**:

```bash
if [ "$(uname -s)" = Linux ]; then
  bash scripts/install_lagraph.sh "$HOME/.local/lagraph"
  export LAGRAPH_LIB_DIR="$HOME/.local/lagraph/lib"
fi
cargo build --locked --features server-runtime,datafusion-cypher-engine --bin graph-node
export GRAPH_NODE="$PWD/target/debug/graph-node"
```

**Terminal 1 — database.** If you already have the binary, set `GRAPH_NODE`
to its absolute path instead. This creates a fresh local store and a private
token file. Keep the process running.

```bash
umask 077
export DEMO="$HOME/.local/share/spannercg-demo"
mkdir -p "$DEMO/store" "$DEMO/cache" "$DEMO/source"
test -s "$DEMO/token" || openssl rand -hex 32 > "$DEMO/token"
export CLOUD_PROVIDER=local LOCAL_PATH="$DEMO/store" GRAPH_DATA_CACHE_DIR="$DEMO/cache"
export GRAPH_NAMESPACE=default GRAPH_ID=default GRAPH_CELL_ID=cell-0 GRAPH_CELLS=cell-0
export GRAPH_NODE_ID=node-0 GRAPH_BOLT_ADDR=127.0.0.1:7687
export GRAPH_ADVERTISED_BOLT_ADDR="$GRAPH_BOLT_ADDR" GRAPH_BOLT_NODE_ADDRESSES="node-0=$GRAPH_BOLT_ADDR"
export GRAPH_HTTP_ADDR=127.0.0.1:8443 GRAPH_ADMIN_ADDR=127.0.0.1:9090
export GRAPH_AUTH_TOKEN_FILE="$DEMO/token" GRAPH_ALLOW_PLAINTEXT=true
export GRAPH_CYPHER_ENGINE=datafusion RUST_MIN_STACK=33554432 GRAPH_USAGE_REPORT_ENABLED=false
"$GRAPH_NODE"
```

**Terminal 2 — MCP.** From the SpannerCG checkout, confirm that the metrics
line says `effective="datafusion"` before continuing. The sample uses a
disposable Git repository, not your own.

```bash
curl -fsS http://127.0.0.1:9090/readyz
curl -fsS http://127.0.0.1:9090/metrics | grep '^graph_cypher_engine{'
npm ci
npm run build
umask 077
export DEMO="$HOME/.local/share/spannercg-demo"
test -s "$DEMO/mcp-token" || openssl rand -hex 32 > "$DEMO/mcp-token"
export MCP_TOKEN="$(cat "$DEMO/mcp-token")" HYDRADB_TOKEN="$(cat "$DEMO/token")"
export HYDRADB_URL=http://127.0.0.1:8443 GIT_URL_PREFIX="file://$DEMO/source/"
git init -q "$DEMO/source/local-demo"
printf 'export function hello(){return 42}\nexport function caller(){return hello()}\n' > "$DEMO/source/local-demo/demo.ts"
git -C "$DEMO/source/local-demo" add .
git -C "$DEMO/source/local-demo" -c user.name=demo -c user.email=demo@example.com commit -qm demo
node dist/mcp/hydradb.js
```

**Terminal 3 — client.** From the SpannerCG checkout:

```bash
export MCP_TOKEN="$(cat "$HOME/.local/share/spannercg-demo/mcp-token")"
TEST_REPO=local-demo TEST_SYMBOL=hello node scripts/test-hydradb-mcp.mjs --index
```

Expect four tools, one file, three nodes, three edges and two incoming
relationships for `hello`. To use your own client, see [MCP](#mcp).
To try real repos, stop terminal 2, set `GIT_URL_PREFIX` to where they are, like
`https://github.com/my-org/`, then restart the server.
Stop both servers with Ctrl+C. The demo store and tokens persist under
`$HOME/.local/share/spannercg-demo` until you remove that directory.

## Index and query

Use Node 24. Set `HYDRADB_TOKEN` through your secret manager. Use a dedicated
graph and a unique stable `HYDRADB_REPO` for each checkout you want to serve.
The graph and its write-capable cell must already exist.

```sh
npm ci
npm run build
export HYDRADB_URL=https://hydradb.example.com
export HYDRADB_REPO=team/service
export HYDRADB_GRAPH=default HYDRADB_NAMESPACE=default HYDRADB_CELL=cell-0
node dist/bin/codegraph.js index /path/to/checkout
node dist/bin/codegraph.js status --json
node dist/bin/codegraph.js query handleRequest --limit 10
```

For a disposable local backend use `http://127.0.0.1:8443` and that node's token. The client posts to
`/v1/graphs/{graph}/query` with a bearer token and `X-Graph-Namespace`.

`index` and `sync` both rebuild a snapshot. Run one writer per repo, on a
complete checkout. Use the same `--scip` inputs on each build if required.
`CodeRepository.snapshot` selects the current `CodeFile` and `CodeSymbol`
nodes, whose `part` starts with it; `CODE_EDGE.kind` identifies each relationship. Each row's `details`
preserves the original metadata as JSON. Every batch is checked before the
pointer moves, and then older snapshots are removed, also those that a killed index
left behind. This is not an incremental mirror or an import of an existing Spanner
database.

Each repo can have its own graph namespace: `{repo}` in `HYDRADB_NAMESPACE` stands
for the repo name in base64url. The `CodeRepository` nodes are then in the
namespace of the name `repos`. Without `{repo}` all repos share one namespace.
A search reads the symbols of a repo in 8 parts, because the database stops a
query at 100,000 rows. That is enough for about 800,000 symbols per repo. Graphs
from before the parts existed are not searchable: use a new namespace and index again.

`HYDRADB_URL` selects this command set instead of legacy Spanner routing.
The Spanner portal, registry, cross-repo tools and source browsing are not
part of this service. Re-index from source rather than running `setup`.

## Local DataFusion test

Build a current graph node with `server-runtime,datafusion-cypher-engine`.
Set `GRAPH_CYPHER_ENGINE=datafusion` **on the database process**, not the MCP.
Use a fresh local store, loopback listeners and a test token. The public v0.6.0
image's DataFusion implementation lacks required mutation support; its default
engine is not DataFusion.

After building this project, set `HYDRADB_TOKEN` and run:

```sh
TEST_DATAFUSION_ADMIN=http://127.0.0.1:9090 HYDRADB_URL=http://127.0.0.1:8443 \
  npx vitest run __tests__/hydradb-datafusion.test.ts
```

The test checks the effective engine in `/metrics`, starts a local HTTP MCP,
indexes a temporary checkout under a random repository ID, checks a call edge,
then replaces the graph. It leaves the final snapshot in the test store.

## MCP

Set `MCP_TOKEN` to a separate, random bearer secret for Streamable HTTP.
Leave `GIT_URL_PREFIX` unset for read-only tools, ideally with a read-only DB
credential. Set it to enable `graph_index`:

```sh
export GIT_URL_PREFIX=https://github.com/my-org/
export GIT_TOKEN=...   # only for private repos: read access to their contents
node dist/mcp/hydradb.js
```

Connect a native MCP client to `http://127.0.0.1:8080/mcp` with header
`Authorization: Bearer <MCP_TOKEN>`. Requests with browser origins are rejected.

| Tool | Arguments |
| --- | --- |
| `graph_index` | `{"repos":["api","web"]}`: add or rebuild up to 50 repos under the prefix |
| `graph_status` | `{}`: every repo with its counts and the state of its last index |
| `graph_search` | `{"repo":"api","text":"handler"}`: up to 50 symbols |
| `graph_neighbors` | `{"repo":"api","symbol":"<ID from graph_search>","direction":"in"}`: up to 50 edges |

`graph_index` returns immediately. The server clones the default branch of one
repo after the other into its temporary directory and indexes it. `graph_status`
reports `queued`, `running`, `done` or `failed` with the error. Once a day the
server rebuilds the repos whose default branch moved and retries the failed ones.
The list is in the database, so a restarted server continues where it stopped. A repo
that stops the server twice, most likely because it needs more memory, is not tried
again until its default branch moves or a client calls `graph_index`. Run one replica.

Any authenticated client can index and read every repo that `GIT_TOKEN` can
read under the prefix. Clients cannot choose another host or a server path, or
submit arbitrary queries. Local stdio clients can instead run
`node dist/bin/codegraph.js serve --mcp` with the same environment.

From a second terminal with `MCP_TOKEN` set:

```sh
TEST_REPO=api TEST_SYMBOL=handleRequest node scripts/test-hydradb-mcp.mjs --index
```

Omit `--index` to test an existing graph without writing. Set `MCP_URL` to
override the default local endpoint.

## EC2

Use an instance with Docker and private network access to HydraDB. Build
from this checkout. Put the variables above, including both tokens, in a
mode-0600 env file outside the build context (plain `KEY=value`, no `export`).
Keep port 8080 off the public security group.

```sh
docker build -t spannercg-mcp:v1 .
docker run -d --name spannercg-mcp --restart unless-stopped \
  --read-only --tmpfs /tmp --env-file /etc/spannercg.env \
  -p 127.0.0.1:8080:8080 spannercg-mcp:v1
```

On your laptop, run `ssh -N -L 8080:127.0.0.1:8080 user@instance` and use
the local client instructions. Only the MCP token is needed on the laptop.

## Kubernetes

Push the image to your registry and edit [kustomization.yaml](../deploy/k8s/kustomization.yaml)
to select its tag, backend and Git URL prefix. Provide `spannercg-credentials` via
your cluster secret manager or a protected env file with only `HYDRADB_TOKEN`,
`MCP_TOKEN` and, for private repos, `GIT_TOKEN`. Use the intended namespace consistently.

```sh
kubectl create secret generic spannercg-credentials --from-env-file=/secure/tokens.env
kubectl kustomize deploy/k8s
kubectl apply -k deploy/k8s
kubectl rollout status deployment/spannercg-mcp
kubectl port-forward service/spannercg-mcp 8080:8080
```

`/healthz` checks the process; `/readyz` queries the configured backend.
If the backend's certificate comes from a private CA, mount the CA and set
`NODE_EXTRA_CA_CERTS` to its path.
The Service is ClusterIP only. Keep it private; use TLS if connecting
outside a tunnel. Size scratch space and memory for the largest repo. Restart
the deployment after rotating credentials.
