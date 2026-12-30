#!/usr/bin/env node
/** Mutant: state counts published under min_bucket_size (targets F14). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ stateCountBelowMinBucket: true });
