#!/usr/bin/env node
/** Mutant: MQTT invalid payloads are stored; reject audits skipped (targets E). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ mqttStoreInvalid: true });
