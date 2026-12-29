# CSV import and week aggregates

## Sub-features

- `admin import-csv` while `serve` runs: idempotent, all-or-nothing, audited, no cell contents in output
- `granularity: "week"` policy: closed ISO UTC weeks, per-week sensitivity filter and stride

## Driving it with the harness

`harness/scenarios/d-csv-week.test.ts`. Bounds and calendar edge cases: `test/unit/csv-week.test.ts`.
