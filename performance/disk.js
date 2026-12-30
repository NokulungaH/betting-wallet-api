// Prints how long this machine's disk takes to save something safely. Each accepted bet has to wait for that.
import { closeSync, fsyncSync, openSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';

const file = join(process.argv[2], 'disk-speed');
const handle = openSync(file, 'w');
const block = Buffer.alloc(4096, 1);
const times = [];
for (let i = 0; i < 300; i++) {
  const start = performance.now();
  writeSync(handle, block);
  fsyncSync(handle);
  times.push(performance.now() - start);
}
closeSync(handle);
rmSync(file);
times.sort((a, b) => a - b);
console.log(`Disk: half of safe writes within ${times[150].toFixed(1)} ms, 95% within ${times[285].toFixed(1)} ms.`);
