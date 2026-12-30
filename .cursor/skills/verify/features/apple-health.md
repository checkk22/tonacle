# Feature: Apple Health import

## Ready when

- `admin import-apple-health <export.xml|export.zip>` streams the XML (sax), refuses DTD/ENTITY
- Closed HealthKit map → metrics; unknown types/units ignored and counted by type
- Atomic import via the same `import_keys` path as CSV; reimport is idempotent
- Structured report: read / imported / duplicates / ignored_by_type / rejected_by_reason / excluded_frozen (same storage counter as CSV)
- Scenario E drives the product binary: import → week aggregate on a single-metric allowlist → opaque deny off-list → verify-audit → reimport

## Not this feature

- Brand-specific CSV remapping, full HealthKit coverage, sleep stage analytics beyond asleep duration
