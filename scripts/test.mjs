import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
process.chdir(fileURLToPath(new URL('..', import.meta.url)));
function find(d) {
  return readdirSync(d, { withFileTypes: true }).flatMap((x) =>
    x.isDirectory()
      ? find(path.join(d, x.name))
      : /\.test\.(mjs|ts)$/.test(x.name)
        ? [path.join(d, x.name)]
        : [],
  );
}
const concurrency = Number(process.env.AGY_TEST_CONCURRENCY || 4);
if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16) throw Error('AGY_TEST_CONCURRENCY must be 1..16');
const r = spawnSync(process.execPath, ['--import', 'tsx', '--test', '--test-concurrency='+concurrency, ...find('tests').sort()], {
  stdio: 'inherit',
});
process.exitCode = r.status ?? 1;
