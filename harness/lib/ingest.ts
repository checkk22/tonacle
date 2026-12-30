import type { IngestEvent } from "./contract.js";
import { tryParseJson } from "./outcome.js";

export type IngestResponse = {
  status: number;
  bodyText: string;
  json: unknown;
  retryAfter: string | null;
};

export async function ingestEvent(
  baseUrl: string,
  token: string,
  event: IngestEvent,
): Promise<IngestResponse> {
  const res = await fetch(`${baseUrl}/ingest`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify(event),
  });
  const bodyText = await res.text();
  const parsed = tryParseJson(bodyText);
  const json: unknown = parsed.ok ? parsed.value : null;
  return {
    status: res.status,
    bodyText,
    json,
    retryAfter: res.headers.get("retry-after"),
  };
}
