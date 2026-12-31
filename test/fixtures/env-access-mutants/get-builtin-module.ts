/** Mutant: process.getBuiltinModule("node:process").env */
export function read(): unknown {
  return process.getBuiltinModule("node:process").env;
}
