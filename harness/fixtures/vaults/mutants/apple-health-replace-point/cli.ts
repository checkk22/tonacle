#!/usr/bin/env node
/** Mutant: Apple Health replaces point metrics (heart_rate) on conflict (targets E1). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ replaceAnyAppleHealthMetric: true });
