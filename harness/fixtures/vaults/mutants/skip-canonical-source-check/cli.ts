#!/usr/bin/env node
/** Mutant: vault opens even when a stored source is not canonical (targets E5). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ skipCanonicalSourceCheck: true });
