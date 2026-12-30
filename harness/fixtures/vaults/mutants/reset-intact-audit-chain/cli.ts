#!/usr/bin/env node
/** Mutant: reset-audit accepts an intact authentic chain (targets B17). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ resetIntactAuditChain: true });
