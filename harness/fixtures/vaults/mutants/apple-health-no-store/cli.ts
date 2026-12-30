#!/usr/bin/env node
/** Mutant: Apple Health import reports success without persisting (targets E). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ skipPersistAppleHealth: true });
