#!/usr/bin/env node
/** Mutant: MQTT duplicate skip still writes allow audit (targets F7). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ mqttAllowOnSkip: true });
