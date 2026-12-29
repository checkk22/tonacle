import type { Domain } from "../contracts/domain.js";
import type {
  AuditWriterPort,
  IngestAccepted,
  IngestPort,
  IngestRejected,
} from "../contracts/ports.js";
import {
  IngestEventSchema,
  type DomainRecord,
  type IngestEventWire,
} from "../contracts/records.js";
import {
  applySensitivityFloor,
  type FlooredSensitivity,
} from "../contracts/sensitivity.js";
import { newRequestId } from "../contracts/tokens.js";
import type { CapabilityTokenPort } from "../contracts/tokens.js";
import { nowIso, newRecordId } from "../audit/service.js";
import type { DomainStore } from "../storage/domain-store.js";
import { insertMetricRecord } from "../storage/domain-store.js";

export function createIngestPort(
  store: DomainStore,
  audit: AuditWriterPort,
): IngestPort {
  return {
    async ingest(input): Promise<IngestAccepted | IngestRejected> {
      const { verified, domain, source, sensitivity, record } = input;
      const tok = verified.token;
      if (tok.kind !== "ingest") {
        await audit.append({
          decision: "deny",
          token_id: tok.token_id,
          ts: nowIso(),
        });
        return { ok: false };
      }
      if (tok.domain !== domain || tok.source !== source) {
        await audit.append({
          decision: "deny",
          token_id: tok.token_id,
          ts: nowIso(),
        });
        return { ok: false };
      }
      if (!tok.allowed_kinds.includes(record.kind)) {
        await audit.append({
          decision: "deny",
          token_id: tok.token_id,
          ts: nowIso(),
        });
        return { ok: false };
      }
      const handle = store.open(domain);
      const sealed = store.dbFor(handle);
      insertMetricRecord(sealed, record, sensitivity);
      await audit.append({
        decision: "allow",
        token_id: tok.token_id,
        ts: nowIso(),
      });
      return {
        ok: true,
        record_id: record.id,
        effective_sensitivity: sensitivity,
      };
    },
  };
}

export type HttpIngestResult =
  | { status: number; body: { ok: true } }
  | { status: number; body: { error: { code: string } } };

function eventToRecords(
  event: IngestEventWire,
): Array<{ record: DomainRecord; floored: FlooredSensitivity }> {
  const metrics = event.metrics ?? {};
  const names = Object.keys(metrics);
  const out: Array<{ record: DomainRecord; floored: FlooredSensitivity }> = [];
  const floored = applySensitivityFloor(
    event.domain as Domain,
    "metric",
    event.sensitivity,
  );
  const notesParts: string[] = [];
  if (event.raw_notes) notesParts.push(event.raw_notes);
  if (event.payload) notesParts.push(`payload:${JSON.stringify(event.payload)}`);
  const raw_notes = notesParts.length > 0 ? notesParts.join("\n") : undefined;

  for (const metric of names) {
    const value = metrics[metric];
    if (typeof value !== "number") continue;
    out.push({
      floored,
      record: {
        kind: "metric",
        id: newRecordId(),
        sensitivity: floored.value,
        source: event.source,
        occurred_at: event.occurred_at,
        fields: {
          metric,
          value,
          ts: event.occurred_at,
          ...(raw_notes !== undefined ? { raw_notes } : {}),
        },
      },
    });
  }
  return out;
}

export async function handleIngestHttp(opts: {
  rawBody: string;
  bearer: string | undefined;
  tokens: CapabilityTokenPort;
  ingest: IngestPort;
  audit: AuditWriterPort;
}): Promise<HttpIngestResult> {
  const requestId = newRequestId(newRecordId());

  const deny = async (tokenId: string): Promise<HttpIngestResult> => {
    await opts.audit.append({
      decision: "deny",
      token_id: tokenId,
      ts: nowIso(),
    });
    return { status: 403, body: { error: { code: "PERMISSION_DENIED" } } };
  };

  if (!opts.bearer) {
    return deny("unknown");
  }

  const verified = await opts.tokens.verifyIngestToken(
    opts.bearer,
    new Date(),
    requestId,
  );
  if (!verified) {
    return deny("unknown");
  }

  let event: IngestEventWire;
  try {
    const parsed = IngestEventSchema.safeParse(
      JSON.parse(opts.rawBody) as unknown,
    );
    if (!parsed.success) {
      return deny(verified.token.token_id);
    }
    event = parsed.data;
  } catch {
    return deny(verified.token.token_id);
  }

  if (
    event.domain !== verified.token.domain ||
    event.source !== verified.token.source
  ) {
    return deny(verified.token.token_id);
  }

  const records = eventToRecords(event);
  if (records.length === 0) {
    return deny(verified.token.token_id);
  }

  for (const { record, floored } of records) {
    const result = await opts.ingest.ingest({
      requestId,
      verified,
      domain: event.domain,
      source: event.source,
      sensitivity: floored,
      record,
    });
    if (!result.ok) {
      return { status: 403, body: { error: { code: "PERMISSION_DENIED" } } };
    }
  }

  return { status: 200, body: { ok: true } };
}
