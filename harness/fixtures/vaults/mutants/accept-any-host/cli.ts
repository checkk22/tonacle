#!/usr/bin/env node
/** Mutant: skips Host allowlist (targets H1 DNS-rebinding). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ acceptAnyHost: true });
