#!/usr/bin/env node
/** Mutant: mint/rotate skips the 90-day MCP expires_at ceiling (targets G10). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ ignoreMaxMcpTtl: true });
