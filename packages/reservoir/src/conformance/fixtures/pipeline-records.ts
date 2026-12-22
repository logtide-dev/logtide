// Records as the ingestion pipeline and masking hand them to the storage, with
// the identifiers taken from each. Held on both sides: see suites/pipeline-records.ts.

export interface PipelineRecordFixture {
  message: string;
  service: string;
  level: string;
  metadata: Record<string, unknown>;
  traceId?: string;
  identifiers: string[][];
}

export const PIPELINE_RECORDS: PipelineRecordFixture[] = [
  {
    "message": "[REDACTED_PW] user=alice42 status 500",
    "service": "api",
    "level": "error",
    "metadata": { "pwd": "[REDACTED]", "user_id": "alice42", "http_status": 500 },
    "identifiers": [["user_id", "alice42"]]
  },
  {
    "message": "request_id=req-7f3a9c21 duration=12.5 cached=true note=\"two words\"",
    "service": "api",
    "level": "info",
    "metadata": { "request_id": "req-7f3a9c21", "duration": 12.5, "cached": true, "note": "two words" },
    "identifiers": [["request_id", "req-7f3a9c21"]]
  },
  {
    "message": "{\"order\":{\"id\":7,\"tags\":[\"a\",\"b\"],\"total\":0.1},\"city\":\"Città 東京\",\"empty\":\"\"}",
    "service": "shop",
    "level": "warn",
    "metadata": { "order": { "id": 7, "tags": ["a", "b"], "total": 0.1 }, "city": "Città 東京", "empty": "" },
    "identifiers": []
  },
  {
    "message": "nothing to extract here",
    "service": "shop",
    "level": "info",
    "metadata": { "http_status": "kept as text", "big": 9007199254740991 },
    "traceId": "0af7651916cd43dd8448eb211c80319c",
    "identifiers": [["trace_id", "0af7651916cd43dd8448eb211c80319c"]]
  }
];
