#!/usr/bin/env node
/** Mutant: inauthentic-chain message injects raw dataDir (targets B9 / D1). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ unquotedAuditChainDataDir: true });
