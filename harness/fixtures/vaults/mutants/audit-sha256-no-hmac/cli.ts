#!/usr/bin/env node
/** Mutant: audit chain linked with SHA-256 without HMAC key (targets B5). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ auditSha256NoHmac: true });
