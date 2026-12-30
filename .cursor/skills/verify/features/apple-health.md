# Feature: Apple Health import

## Ready when

- `admin import-apple-health <export.xml|export.zip>` streams the XML (sax + StringDecoder); rows enter one prepared-statement transaction (no intermediate row/record arrays)
- iOS internal `HealthData` DTD (ELEMENT/ATTLIST only, bounded) accepted; ENTITY/SYSTEM/PUBLIC/% refused (XXE / billion laughs still blocked)
- Closed HealthKit map → metrics; unknown types/units ignored and counted by type (`Map`, ≤256 keys + `__other__`)
- Strict decimal values; non-negative unless the map allows; absolute magnitude bound
- Zip only `export.xml` or `apple_health_export/export.xml` (single match, entry cap)
- Cap is on **retained** mapped records (1e6); ignored tags do not consume the cap
- Atomic import via the same `import_keys` path as CSV; reimport is idempotent
- Structured report: read / imported / duplicates / ignored_by_type / rejected_by_reason / excluded_frozen (same storage counter as CSV)
- Scenario E drives the product binary with a real iOS-style DTD header: import → week aggregate on a single-metric allowlist → opaque deny off-list → verify-audit → reimport
- Unit test: 1M retained rows under a fixed RSS budget (<512 MiB peak delta)

## Not this feature

- Brand-specific CSV remapping, full HealthKit coverage, sleep stage analytics beyond asleep duration
- Daily rollup / source dedupe (follow-up PR)
