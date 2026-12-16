# Trace sampling

A project can keep only a share of the traces it receives. Sampling happens when spans arrive at the OTLP traces endpoint (`/v1/otlp/traces`, also served under `/api/v1/otlp/traces`), before anything is stored. Dropped spans are never written and cannot be recovered.

## Setting the rate

Open the project, go to Settings, then Sampling. The rate is a percentage from 0.1 to 100 with up to 3 decimals (the default is 100, which keeps everything). Owners and admins of the organization can change it; members see it read only. Lowering the rate asks for confirmation. Raising it saves directly.

The same setting is available over the API with a user session (an API key gets `401`):

- `GET /api/v1/projects/:id/trace-sampling` returns `{ rate, storedSpans7d, sampledOutSpans7d, sampledOutSpans24h, meteringEnabled }`. The span counts are recorded by usage metering: with `METERING_ENABLED=false` they say nothing, and the settings leave the expected volume out.
- `PUT /api/v1/projects/:id/trace-sampling` with `{ "rate": 10 }` changes it (owners and admins). Changing the rate is written to the audit log as `project.trace_sampling_changed`.

A change applies to spans that arrive after it. With several backend processes the new rate reaches all of them within 10 seconds, and during that time a trace that spans processes can be kept by one and dropped by another.

## How a trace is chosen

The decision is made per trace, so a kept trace is complete and a dropped one is gone entirely, whatever request its spans arrive in.

- The randomness of a trace is the last 14 hex digits of its trace id (32 hex digits). Any other kind of id is hashed. Because of this, trace ids must be random, as the OpenTelemetry SDKs generate them: sequential or otherwise patterned ids make the share that is kept drift away from the rate.
- A span's `tracestate` can carry an explicit randomness value, `ot=rv:<14 hex digits>`. When present it is used instead of the trace id. If only some spans of a trace carry it, the spans of that trace can be split.
- Errors get no special treatment: an error trace is dropped like any other. To keep every error, sample in the OpenTelemetry Collector with a tail sampling policy and leave this setting at 100.
- Spans that are dropped are accepted, the exporter gets a normal success answer, and they are not reported as rejected.

## Upstream sampling

When an SDK or a collector already sampled the trace, it can record its sampling threshold in `tracestate` as `ot=th:<hex>`. LogTide uses it only for counting: each span stands for the spans it represents, and its weight is the larger of the weight of the project rate (100 divided by the rate in percent) and the weight of the upstream threshold. Only the project rate decides whether a span is kept. At a rate of 100 nothing is dropped, but a span with `th` still counts for the spans it stands for. A malformed `tracestate` is ignored: it never rejects a request.

## What is estimated

Each stored span keeps its weight. Counts, error counts, error rates, averages, sums and rates are computed from the weights, so they estimate what was sent. Percentiles are computed on the stored spans.

Estimated numbers are marked where they are shown:

- In the Analyze and Operations tabs of the traces page, counts and error rates carry a `~`, and a hint explains that they are estimated. A group with few stored spans says so.
- The span duration heatmap and the latency histogram show the same hint.
- The API says it in the response: `estimated` on `GET /api/v1/spans/aggregate`, `/spans/heatmap`, `/traces/operations`, `/traces/latency-histogram`, and on the nodes and edges of `/traces/service-map`. Dashboard trace panels, metrics sources, the digest and the MCP trace tools say it too, see [mcp.md](mcp.md).
- Span alert rules use estimated counts and rates, but a group needs enough stored spans (`minSpans`) before a percentile, average or error rate rule has a value.

These stay as stored, because they sit next to rows you can count: the trace list and its facets, the volume chart, the stats line and the span list. The hourly and daily span rollups are not rewritten either, so counts read from them are not scaled.

## Quotas and usage

Quotas and usage count the spans that are stored. Spans that are sampled out are not billed and do not count towards a span quota. An organization over its span quota gets `200` for a request whose spans are all dropped by sampling, and `429` as before when something would have been stored. The settings page shows the spans sampled out in the last 24 hours and an estimate of the expected volume per day.
