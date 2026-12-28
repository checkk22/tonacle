import { z } from "zod";

/** ISO-8601 with timezone; rejects `"never"` and non-dates. */
export const iso8601ExpiresAt = z
  .string()
  .refine((value) => value !== "never", {
    message: 'expires_at "never" is rejected',
  })
  .refine(
    (value) =>
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(
        value,
      ),
    { message: "expires_at must be ISO-8601 with timezone" },
  )
  .refine((value) => !Number.isNaN(Date.parse(value)), {
    message: "expires_at must be a valid datetime",
  });
