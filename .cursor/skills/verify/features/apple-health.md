# Feature: Apple Health import

## Ready when

- `admin import-apple-health <export.xml|export.zip>` streams the XML (sax + StringDecoder); rows enter one prepared-statement transaction (no intermediate row/record arrays)
- iOS internal `HealthData` DTD (ELEMENT/ATTLIST only, bounded) accepted; ENTITY/SYSTEM/PUBLIC/% refused (XXE / billion laughs still blocked)
- Closed HealthKit map → metrics; unknown types/units ignored and counted by type (`Map`, ≤256 keys + `__other__`)
- Strict decimal values; non-negative unless the map allows; absolute magnitude bound
- Zip only `export.xml` or `apple_health_export/export.xml` (single match, entry cap)
- Cap is on **retained** mapped records (1e6); ignored tags do not consume the cap
- Cumulative metrics (`steps`, `sleep_minutes`, `active_energy`) stored as one noon-UTC point per closed local day; sleep uses the wake day
- Source dedupe: Apple Watch, else non-phone wearable (most samples), else iPhone (`watch` | `other_wearable` | `phone`; device model first); memory is groups `(metric, local day, source)`, never a record list
- Two streaming passes; reimport is idempotent; a richer unfrozen day may `replace`; a frozen week conflicts and rolls back
- Sax value conflicts surface as `conflicting value` + audit deny (try/catch around `saxParser.write`), no stack dump
- Internal DTD: ELEMENT/ATTLIST + comments only; `<?pi?>` refused
- Report includes `deduped`, `replaced`, `partial_day_excluded`
- Scenario E1: DTD iOS + HR week aggregate; E2: Watch/iPhone + Garmin/iPhone + Watch/Garmin (steps avg 5200), sleep avg 480
- Unit test: 1M retained rows under a fixed RSS budget (<512 MiB peak delta); 50k conflict deny

## Not this feature

- Brand-specific CSV remapping, full HealthKit coverage, sleep stage analytics beyond asleep duration
