#!/usr/bin/env node
/** Mutant: rotate-token ignores a lowered min_bucket_size (targets G7 widen). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ ignoreMinBucketWiden: true });
