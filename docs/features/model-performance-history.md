# Per-model performance history

The Dashboard's **Model Performance History** panel plots individual generation
requests for one model at a time. Its default **Prefill vs decode** chart
compares prompt processing and token generation in tokens per second. Separate
views show each rate, time to first token, and speculative draft acceptance.

## Measurements

| View | API field | Unit | Meaning |
|---|---|---|---|
| Prefill vs decode | `promptTps`, `measuredDecodeTps` | tokens/second | Compares the two rates reported by the engine for each request |
| Decode tok/s | `decodeTps` | generated tokens/second | llama.cpp `predicted_per_second`, or the Manager's completion-token/wall-time fallback when engine timings are unavailable |
| Prompt tok/s | `promptTps` | prompt tokens/second | llama.cpp `prompt_per_second`; unavailable for historical or remote rows that did not report it |
| TTFT | `ttftMs` | milliseconds | engine-reported prompt/prefill time; this is not queue wait |
| Draft acceptance | `draftAcceptance` | ratio shown as percent | `draftAccepted / draftTotal`; unavailable when no draft tokens were attempted |

Every point also includes its stored model key, display model/backend, timestamp,
and peak same-model concurrency (`slots`). Missing evidence is `null`, never an
invented zero.

The comparison uses engine-reported prompt and decode timings. A missing
measurement leaves a gap in its series. The standalone decode view retains
the completion-token/wall-time fallback for requests without decode timings.

## Scenario labels

Cache evidence labels a request as:

- `cold` when llama.cpp reports exactly zero cached prompt tokens;
- `warm-prefix` when it reports one or more cached prompt tokens;
- `unknown` when the backend supplies no cache measurement.

Ordinary requests have workload `general`. A controlled benchmark may disclose a
repetition-heavy workload with this request header:

```http
X-Llama-Manager-Workload: repetition-assisted
```

Only `repetition-assisted` is accepted as a special label; absent or unsupported
values normalize to `general`. This prevents warm repeated-prefix headline rates
from being presented as general novel-text decode performance.

## Fleet status and node selection

The fleet status summary shows each host's active model, GPU and CPU
temperatures, and queue load. If a peer cannot provide telemetry, its readings
are unavailable and the other hosts' summaries remain visible.

**Performance Analytics** starts on **This node**. On Frostburn, select
**Drakemore** to see that host's live and historical temperature, GPU load and
power, memory, queue, context, token usage, and generation graphs. Model request
statistics and per-model performance history also follow the selected host.
The time window and model filter apply to that host's history, including
requests sent directly there.

Host operations and model controls still apply to the connected Manager.
If the selected peer goes offline or lacks a metric, choose **This node**
to return to the connected host's data.

A forwarded request can appear in both hosts' per-request histories. These
graphs show the selected host's own records. The fleet table below uses the
serving node's counters when available.

## Model Speed Ranking

The Dashboard's **Model Speed Ranking** uses compact, logarithmically scaled
bars so large differences in throughput remain readable. Labels show the raw
rate in tokens per second. Rates around 10–150 tok/s are typical reference
values. The ranking treats history buckets above 10,000 tok/s as corrupt and
excludes them from this view. Raw history logs retain all recorded buckets.

## Average tok/s by Time Window

The Analytics table shows Frostburn's local rows alongside rows attributed to
its peers. The **Drakemore** rows include generations that Drakemore served
locally, including direct client requests. Each row uses the serving node's
counts and average rates for 24 hours, 7 days, 30 days, and all time.

When a peer returns its history, the table uses the peer's locally served rows
in place of Frostburn's observations of requests it forwarded to that peer.
This counts each relayed request once. If the peer is unreachable or cannot
serve the history API, the table keeps Frostburn's observations. Frostburn's
local rows and the rows for other peers are unaffected.

Use `GET /api/analytics/models?fleet=1` for the same fleet view. Without
`fleet=1`, the endpoint returns the connected Manager's own records.

## Durable records and API

The Manager appends one JSON object per completed generation to
`data/requests.jsonl`. New rows preserve llama.cpp's names for the additional
engine evidence: `prompt_per_second`, `draft_n_accepted`, `draft_n`, and
`workload`. Existing compact rows remain readable and naturally return `null` for
measurements they never captured.

Request chronological points with:

```bash
llm request GET /api/analytics/request-series \
  --query window=24h \
  --query model=Qwen3.8-27B-UD-Q4_K_XL.gguf \
  --json
```

`window` accepts `24h`, `7d`, `30d`, or `all`; an unknown value safely falls back
to `all`. `model` is an optional exact stored model key. The response contains
chronological `points` plus `models` and `workloads` metadata for dashboard
filters. The placement fields `instanceId` and `gpuDevices` are nullable.
The older `/api/analytics/request-stats` aggregate/table contract is
unchanged.

To read another Manager from the same dashboard API, add
`--query peer=<configured-backend-id>` to the command. The peer must be an
enabled, tested Llama Manager backend. A peer lookup reads that Manager's own
history even when the two Managers list each other as backends. If the peer is
unreachable, switch to the local node to view its history.

The dashboard reads fleet summaries from `GET /api/analytics/peers`. Use
`GET /api/analytics/peer/:id/:metric` for a configured, enabled, tested peer.
Supported read-only metrics are `stats`, `live`, `history`, `crashes`,
`request-stats`, and `request-series`. Each peer lookup requests that host's
own data with a bounded timeout.

## Dashboard behavior

Choose a model and scenario, then select a comparison or single-metric chart.
Use the chronological table for exact values and scenario labels.

For new requests served by local llama.cpp, **Model instance (launcher)**
filters by the model and its serving launcher. The GPU filter narrows the
history to confirmed device placements. Historical samples and forwarded requests without placement
evidence remain available in the unfiltered history. A multi-GPU placement
appears as a group with the throughput of the whole request. Use the individual
GPU resource charts to inspect device utilization, power, memory, and temperature.
