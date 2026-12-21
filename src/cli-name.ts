import { resolve } from 'node:path';

// Node resolves the entry module through symlinks but keeps the invoked path in argv.
// Workers inherit the same spelling for commands in error messages and examples.
const entry = process.argv[1];
const installed = entry?.endsWith('/aztec-eez') && entry !== resolve(import.meta.dirname, '../aztec-eez');
export const cliName = process.env.EEZ_CLI_NAME ?? (installed ? 'aztec-eez' : './aztec-eez');
