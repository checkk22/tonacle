#!/usr/bin/env node
/** Mutant: public-capped MCP token gets {"values":[...]} success (targets B6). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ malformedPublicSuccess: true });
