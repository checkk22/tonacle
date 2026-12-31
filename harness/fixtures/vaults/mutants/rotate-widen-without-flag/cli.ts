#!/usr/bin/env node
/** Mutant: rotate-token widens a policy without --allow-widen (targets G7). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ allowWidenWithoutFlag: true });
