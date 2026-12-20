import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { group, nodePath, read } from './state.ts';

// A fresh process for each wallet and setup journal. Preserve the exact
// exit status so callers can safely resume the first interrupted node.
const { count } = read('network');
if (process.env.EEZ_ROLLUPS !== undefined && Number(process.env.EEZ_ROLLUPS) !== count) {
  throw Error('The active network uses EEZ_ROLLUPS=' + count + '. Use a fresh EEZ_RUN_DIR to change the group size');
}
for (let i = 0; i < count; i++) {
  const run = spawnSync(process.execPath, process.argv.slice(2), {
    stdio: 'inherit', env: { ...process.env, EEZ_GROUP: group, EEZ_STATE: join(group, nodePath(i)) },
  });
  if (run.error) throw run.error;
  if (run.status !== 0) process.exit(run.status ?? 1);
}
