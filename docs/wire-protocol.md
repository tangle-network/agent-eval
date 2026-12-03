# Wire protocol

Use the agent-eval CLI or HTTP server to call the TypeScript evaluation runtime from another language. Download the schema for your installed release with `agent-eval openapi --out openapi.json`. The npm package also exports it at `@tangle-network/agent-eval/openapi.json`.

## Mental model

The shared judge, rubric lookup and version handlers are available over HTTP and stdio. Trace and feedback ingestion require an HTTP server with the corresponding stores. The separate [distributed driver](./distributed-driver.md) describes the worker-side `/dispatch` contract.

## Two transports, one contract

Use HTTP for a long-lived service and stdio for a one-shot job. For many requests in one subprocess, use `rpc-batch`.

## Methods

### `judge`: score content against a rubric

Choose a name from `GET /v1/rubrics` or pass an inline rubric. Configure a model transport before judging. Compare scores using the full `rubricVersion`. When its digest scheme changes, recheck the rubric before pooling scores across releases. Legacy untagged digests require the same care.

### `listRubrics`: discover what's registered

`GET /v1/rubrics` returns the current registry with dimensions, weights and rubric versions. Use this response to populate a client selector.

### `version`: server + wire-protocol versions

Read `GET /v1/version` to identify the running package and its wire protocol. Use `wireVersion` for compatibility decisions.

### `traces.ingest`: batch-ingest production trace events

Send a JSON object containing an `events` array to `POST /v1/traces/ingest`, or send one event per line with `Content-Type: application/x-ndjson`. Check the returned per-event errors before retrying. Trace storage is append-only, so consumers that replay events should deduplicate by `eventId`.

### `feedback.ingest`: ingest a review/feedback trajectory

Post a trajectory to `/v1/feedback`. Reuse its ID when replacing the same record. To enable the ingestion endpoints, embed the server with `createApp({ stores: { traceStore, feedbackStore } })` from `@tangle-network/agent-eval/wire` and supply the stores you need.

### `GET /healthz`: liveness

Use this endpoint to check that the HTTP server is listening.

### `GET /openapi.json`: full spec

Fetch the running server's request and response schemas for client generation. To read them offline, use the CLI command at the top of this guide.

## Errors

Inspect `error.code` in the HTTP response body. In stdio RPC, read the `result` or `error` envelope and check the process exit status. For an ingestion service that returns `service_unavailable`, check the server's store configuration. For `llm_not_configured`, configure the caller's model transport.

## Running the server

Start a loopback server, then run the client commands in another shell. Bind to a public interface only on a trusted network with appropriate access controls.

```sh
agent-eval serve --host 127.0.0.1 --port 5005
```

```sh
curl -fsS http://127.0.0.1:5005/openapi.json -o openapi.json
curl -fsS http://127.0.0.1:5005/v1/rubrics
```

## Using stdio RPC

```sh
echo '{}' | agent-eval rpc version
echo '{"rubricName":"anti-slop","content":"The retry budget is checked before each call."}' | agent-eval rpc judge
agent-eval rpc-batch judge < requests.jsonl > results.jsonl
```

## Clients

The [Python client guide](https://github.com/tangle-network/agent-eval/tree/main/clients/python) covers transport selection, judge configuration and ingestion. TypeScript callers can use the package directly. Other languages can generate an HTTP client from the release's OpenAPI document.

## Adding a method

Define the contract in [the wire schemas](https://github.com/tangle-network/agent-eval/blob/main/src/wire/schemas.ts), implement its handler and register the supported transports. Expose HTTP operations through [the OpenAPI builder](https://github.com/tangle-network/agent-eval/blob/main/src/wire/openapi.ts). Exercise the route through its consumer, including the Python client when it exposes the operation.

## Wire-protocol versioning

Check the wire major when connecting a client. Breaking schema changes require a new major. The [wire schema owner](https://github.com/tangle-network/agent-eval/blob/main/src/wire/schemas.ts) documents semantic changes that require a minor bump. Install matching npm and Python package releases when using the Python adapter.
