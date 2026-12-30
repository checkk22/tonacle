#!/usr/bin/env node
/** Mutant: CSV import accepts reserved source apple-health (targets E3). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ acceptReservedAppleHealthSource: true });
