#!/usr/bin/env node
/** Mutant: wire denial message is MCP-prefixed (targets B3). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ denialPrefixedMessage: true });
