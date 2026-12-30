#!/usr/bin/env node
/** Mutant: accepts sliding_weeks window with granularity all (targets G2). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ acceptSlidingOnAll: true });
