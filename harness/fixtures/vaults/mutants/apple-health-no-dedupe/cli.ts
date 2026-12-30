#!/usr/bin/env node
/** Mutant: Apple Health import keeps every source instead of Watch→Phone (targets E2). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ skipAppleHealthDedupe: true });
