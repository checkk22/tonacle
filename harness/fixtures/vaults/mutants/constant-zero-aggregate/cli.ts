#!/usr/bin/env node
/** Mutant: always returns {count:0,avg:0,min:0,max:0,bucket:"all"} (targets B2 witness). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ constantZeroAggregate: true });
