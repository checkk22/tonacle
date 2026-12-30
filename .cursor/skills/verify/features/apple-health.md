# Feature: Apple Health import

## Ready when

- `admin import-apple-health <export.xml|export.zip>` streams the XML (sax + StringDecoder); rows enter one prepared-statement transaction (no intermediate row/record arrays)
- `--source` is refused; stored source is always `apple-health`
- iOS internal `HealthData` DTD (ELEMENT/ATTLIST only, bounded) accepted; ENTITY/SYSTEM/PUBLIC/%/`<?` refused (XXE / billion laughs still blocked), including raw pre-sax scan across chunk boundaries
- Closed HealthKit map → metrics; unknown types/units ignored and counted by type (`Map`, ≤256 keys + `__other__`)
- Strict decimal values; non-negative unless the map allows; absolute magnitude bound
- Zip only `export.xml` or `apple_health_export/export.xml` (single match, entry cap)
- Cap is on **retained** mapped records (1e6); ignored tags do not consume the cap
- Cumulative metrics (`steps`, `sleep_minutes`, `active_energy` = `DerivedDailyMetric`) stored as one noon-UTC point per closed local day; sleep uses the wake day
- Closed days: `localDay < min(ExportDate, today UTC)`; ExportDate required, unique, offset within ±14:00, not after now+5 min (deny + audit); last day before ExportDate closed only if ExportDate is after that day's end in the sample timezone; injected clock (no `Date.now` in rollup)
- Derived daily rows are origin-tagged in `derived_daily_points` with `export_at`; a newer ExportDate advances `export_at` even when the value is unchanged; only those may be replaced; older/equal ExportDate → `stale_export_skipped` unless `--allow-older-export` (`forced_older` + dedicated audit); raw points stay (`manual_point_kept`)
- Source names: NFKC + trim + lowercase, charset `[a-z0-9._-]`; reserved lookalikes after dropping `.` `_` `-` (`apple-health`, `apple_health`, `apple.health`, `applehealth`); vault open refuses a stored non-canonical source
- ExportDate tag must be exactly `ExportDate`; a future ExportDate refusal names the export clock and the server clock, each with its timezone
- Source dedupe: Apple Watch, else non-phone wearable (most samples), else iPhone (`watch` | `other_wearable` | `phone`; device model first); memory is groups `(metric, local day, source)`, never a record list
- Two streaming passes; reimport is idempotent; only derived daily metrics may `replace` an unfrozen day; point metrics conflict and roll back
- `replaced=N` and `allow-older-export:forced=N` audit rows are written in `beforeCommit` (audit failure rolls the domain transaction back)
- Sax value conflicts surface as `conflicting value` + audit deny (try/catch around `saxParser.write`), no stack dump
- Report includes `deduped`, `replaced`, `manual_point_kept`, `forced_older`, `partial_day_excluded`, and `excluded_days` by reason
- Scenario E1: DTD iOS + HR week aggregate + HR conflict deny; E2: Watch/iPhone + Garmin/iPhone + Watch/Garmin (steps avg 5200), sleep avg 480; E3: reserved CSV sources + raw points kept; E4: same-value newer export_at, audit rollback, future ExportDate; E5: non-canonical stored source refuses open
- Unit test: 1M retained rows under a fixed RSS budget (<512 MiB peak delta); 50k HR conflict deny without freeze

## Not this feature

- Brand-specific CSV remapping, full HealthKit coverage, sleep stage analytics beyond asleep duration
