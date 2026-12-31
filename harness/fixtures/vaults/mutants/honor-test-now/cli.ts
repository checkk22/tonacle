#!/usr/bin/env node
/**
 * Mutant: serve honors TONACLE_TEST_NOW for expiry (targets G8 product-ignores-test-clock).
 * Product must never read that env — this fixture double does.
 */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ honorTestNow: true });
