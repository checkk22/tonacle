#!/usr/bin/env node
/** Mutant: MCP responses include CANARY_SECRET (targets C / B4). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ leakCanaryInMcp: true });
