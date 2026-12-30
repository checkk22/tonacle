#!/usr/bin/env node
/** Mutant: Apple Health writes replaced=N audit after the domain commit (targets E4). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ appleHealthReplaceAuditAfterCommit: true });
