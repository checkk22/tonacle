#!/usr/bin/env node
/** Mutant: opaque denial carries sibling detail=CANARY_SECRET (targets B3). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ denialExtraKey: true });
