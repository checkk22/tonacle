#!/usr/bin/env node
/** Mutant: accept Object.prototype names as MQTT state values (targets F18). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ mqttAllowObjectPrototypeState: true });
