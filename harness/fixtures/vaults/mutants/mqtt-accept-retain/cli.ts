#!/usr/bin/env node
/** Mutant: MQTT retain accepted without dedupe (targets F2). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ mqttAcceptRetain: true });
