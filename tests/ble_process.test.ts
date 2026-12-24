import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { superviseBleProcess } from '../src/worktablet/ble_process.ts';

for (const failure of ['silent', 'native-disconnected', 'resume-gap']) {
    test(`BLE ${failure}: expires the old connection and replaces the stalled child`, { timeout: 5000 }, async t => {
        const dir = await mkdtemp(join(tmpdir(), 'worktablet-supervisor-'));
        const controller = new AbortController();
        t.after(() => controller.abort());
        t.after(() => rm(dir, { recursive: true, force: true }));
        const fixture = join(dir, 'bridge.cjs');
        const counter = join(dir, 'starts');
        await writeFile(fixture, `
const fs = require('node:fs');
const count = fs.existsSync(process.argv[2]) ? Number(fs.readFileSync(process.argv[2])) + 1 : 1;
fs.writeFileSync(process.argv[2], String(count));
const emit = (event) => console.log(JSON.stringify(event));
emit({type:'connection', connected:true, generation:count});
if (count === 1) {
  if (process.argv[3] === 'native-disconnected') setTimeout(() => emit({type:'heartbeat', connected:false}), 30);
  if (process.argv[3] === 'resume-gap') setInterval(() => emit({type:'heartbeat', connected:true}), 20);
  setInterval(() => {}, 1000); // Alive process, no useful bridge activity.
} else {
  setInterval(() => emit({type:'heartbeat', connected:true}), 20);
}
`);
        const order: string[] = [];
        let clockJump = 0, generation = 0;
        for await (const line of superviseBleProcess({ command: process.execPath,
            args: [fixture, counter, failure], signal: controller.signal,
            heartbeatTimeoutMs: 200, pollMs: 20, restartDelayMs: 10,
            wallNow: () => Date.now() + clockJump,
            onReset: () => order.push('offline'),
        })) {
            const event = JSON.parse(line);
            if (event.type === 'connection') {
                generation = event.generation;
                order.push(`connected-${generation}`);
                if (generation === 1 && failure === 'resume-gap') clockJump += 10_000;
            }
            if (event.type === 'heartbeat' && event.connected && generation === 2) controller.abort();
        }
        assert.deepEqual(order, ['connected-1', 'offline', 'connected-2']);
        assert.equal(await readFile(counter, 'utf8'), '2');
    });
}
