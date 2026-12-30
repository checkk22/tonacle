#!/usr/bin/env node
/** Mutant: admin creates a vault in an empty data-dir (targets B10). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ adminCreatesMissingVault: true });
