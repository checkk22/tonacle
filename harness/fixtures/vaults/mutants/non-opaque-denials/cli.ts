#!/usr/bin/env node
/** Mutant: denial errors leak distinctive messages (targets B3). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ nonOpaqueDenials: true });
