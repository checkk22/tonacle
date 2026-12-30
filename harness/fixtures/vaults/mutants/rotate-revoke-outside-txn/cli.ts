#!/usr/bin/env node
/** Mutant: rotate-token revokes before mint (outside one step) (targets G5). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ revokeOutsideTxn: true });
