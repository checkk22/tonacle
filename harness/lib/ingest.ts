import type { IngestEvent } from "./contract.js";

export type IngestResponse = {
  status: number;
  bodyText: string;
  json: unknown;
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
  let json: unknown = null;
  try {
    json = JSON.parse(bodyText) as unknown;
  } catch {
    json = null;
  }
  return { status: res.status, bodyText, json };
}
