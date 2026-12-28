import type { DomainDb } from "../domain-db.js";
import { openDomainDb } from "../../storage/domain-db.js";

declare function readHealth(db: DomainDb<"health">): void;

const health = openDomainDb("health", "/tmp/health.db");
const finance = openDomainDb("finance", "/tmp/finance.db");

readHealth(health);

// @ts-expect-error DomainDb<"finance"> is not assignable to DomainDb<"health">
readHealth(finance);
