#!/usr/bin/env node
/** Mutant: ignores policy not_after on aggregate reads (targets G3). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ ignoreNotAfter: true });
