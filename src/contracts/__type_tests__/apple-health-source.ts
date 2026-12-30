import {
  SOURCE_NAME_RE,
  normalizeSourceName,
  type RESERVED_APPLE_HEALTH_SOURCE,
} from "../apple-health-source.js";

const reserved: typeof RESERVED_APPLE_HEALTH_SOURCE = "apple-health";
void reserved;

const canonical: string | undefined = normalizeSourceName("Apple-Health");
void canonical;

// Charset is the closed alphabet after NFKC / trim / lowercase.
const alphabet: RegExp = SOURCE_NAME_RE;
void alphabet;

// @ts-expect-error reserved Apple Health source is a literal, not a free string
const widened: typeof RESERVED_APPLE_HEALTH_SOURCE = "Apple-Health";
void widened;
