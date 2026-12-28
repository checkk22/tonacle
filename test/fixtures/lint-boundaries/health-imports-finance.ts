/** Intentionally illegal: health domain must not import finance. */
import { DOMAIN as finance } from "../../../src/domains/finance/index.js";

export const bad = finance;
