#!/usr/bin/env node
/** Mutant: MCP sets audited before append and swallows desync (targets B12 / B1). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ mcpAuditedBeforeAppend: true });
