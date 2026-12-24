import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createLivePhotoReceiver } from '../src/worktablet/live_photo_receiver.ts';

const end = Uint8Array.of(0xff, 0xff);
const packet = (id: number, data: number[]) => Uint8Array.from([id & 255, id >> 8, ...data]);

test('Wi-Fi 回退照片编号只绑定本张照片，断线和下一张旧协议照片不复用', () => {
    const receiver = createLivePhotoReceiver();
    receiver.receivePacket(packet(0xfffe, Array(16).fill(0x42)));
    receiver.receivePacket(packet(0, [255, 216, 255, 217]));
    assert.ok(receiver.receivePacket(end));
    assert.equal(receiver.completedId(), '42'.repeat(16));
    receiver.receivePacket(packet(0, [255, 216, 255, 217]));
    assert.ok(receiver.receivePacket(end));
    assert.equal(receiver.completedId(), undefined);
    receiver.receivePacket(packet(0xfffe, Array(16).fill(0x42)));
    receiver.reset('断线');
    receiver.receivePacket(packet(0, [255, 216, 255, 217]));
    assert.ok(receiver.receivePacket(end));
    assert.equal(receiver.completedId(), undefined);
    receiver.receivePacket(packet(0xfffe, Array(16).fill(0x42)), 100);
    receiver.expire(6000);
    receiver.receivePacket(packet(0, [255, 216, 255, 217]), 6001);
    assert.ok(receiver.receivePacket(end, 6002));
    assert.equal(receiver.completedId(), undefined);
});

test('超时、断线和新首包都不会把前后两张照片拼到一起', () => {
    const drops: string[] = [];
    const receiver = createLivePhotoReceiver({ idleTimeoutMs: 50, onDrop: reason => drops.push(reason) });
    receiver.receivePacket(packet(0, [0xff, 0xd8, 1]), 0);
    receiver.expire(51);
    receiver.receivePacket(packet(1, [0xff, 0xd9]), 52);
    assert.equal(receiver.receivePacket(end, 53), null);
    receiver.receivePacket(packet(0, [0xff, 0xd8, 2]), 54);
    receiver.reset('断线');
    assert.equal(receiver.receivePacket(end, 55), null);
    receiver.receivePacket(packet(0, [0xff, 0xd8, 3]), 56);
    receiver.receivePacket(packet(0, [0xff, 0xd8, 4, 0xff, 0xd9]), 57);
    assert.deepEqual(receiver.receivePacket(end, 58), Uint8Array.of(0xff, 0xd8, 4, 0xff, 0xd9));
    assert.equal(drops.length, 3);
});

test('拒绝序号跳跃、重复包、超大照片、尾部截断和伪结束包，之后可恢复', () => {
    const receiver = createLivePhotoReceiver({ maxBytes: 8 });
    for (const badPacket of [packet(2, [1]), packet(1, [1, 2, 3, 4, 5, 6, 7]),
        packet(0xffff, [1]), Uint8Array.of(1)]) {
        receiver.receivePacket(packet(0, [0xff, 0xd8]));
        receiver.receivePacket(badPacket);
        assert.equal(receiver.receivePacket(end), null);
    }
    receiver.receivePacket(packet(0, [0xff, 0xd8]));
    receiver.receivePacket(packet(1, [1]));
    receiver.receivePacket(packet(1, [1]));
    assert.equal(receiver.receivePacket(end), null);
    receiver.receivePacket(packet(0, [0xff, 0xd8, 1]));
    assert.equal(receiver.receivePacket(end), null); // 最后一包丢了，没有 JPEG 尾标记。
    receiver.receivePacket(packet(0, [0xff, 0xd8, 0xff, 0xd9]));
    assert.ok(receiver.receivePacket(end));
});

test('只统计完整照片从首个数据包到结束包的接收时间和包数', () => {
    const timing: number[][] = [];
    const receiver = createLivePhotoReceiver({ onComplete: (ms, count) => timing.push([ms, count]) });
    receiver.receivePacket(packet(0, [0xff, 0xd8]), 100);
    receiver.receivePacket(end, 101);
    receiver.receivePacket(packet(0, [0xff, 0xd8]), 210);
    receiver.receivePacket(packet(1, [0xff, 0xd9]), 790);
    receiver.receivePacket(end, 810);
    receiver.receivePacket(end, 820);
    assert.deepEqual(timing, [[600, 2]]);
});

test('持续有小包但超过整张照片时限时也会丢弃', () => {
    const receiver = createLivePhotoReceiver({ idleTimeoutMs: 50, totalTimeoutMs: 70 });
    receiver.receivePacket(packet(0, [0xff, 0xd8]), 0);
    receiver.receivePacket(packet(1, [1]), 40);
    receiver.receivePacket(packet(2, [0xff, 0xd9]), 71);
    assert.equal(receiver.receivePacket(end, 72), null);
});

test('桥接 JSON 经 CLI 拼接并保存真实 JPEG，兼容 18、200 和 242 字节分包', async t => {
    const output = await mkdtemp(join(tmpdir(), 'worktablet-cli-'));
    t.after(() => rm(output, { recursive: true, force: true }));
    const jpeg = await readFile(new URL('./fixtures/sample.jpg', import.meta.url));
    const events: object[] = [{ type: 'status', message: '模拟连接' }];
    const addPacket = (data: Uint8Array) => events.push({ type: 'packet', data: Buffer.from(data).toString('hex') });
    addPacket(packet(0, [0xff, 0xd8, 1]));
    events.push({ type: 'reset', message: '模拟断线' });
    addPacket(end);
    for (const payload of [18, 200, 242]) {
        for (let offset = 0, id = 0; offset < jpeg.length; offset += payload, ++id) {
            addPacket(packet(id, [...jpeg.subarray(offset, offset + payload)]));
        }
        addPacket(end);
    }
    const cli = fileURLToPath(new URL('../src/worktablet/receive_ble.ts', import.meta.url));
    const child = spawn(process.execPath, [cli, '--stdin', '--no-scan', '--output', output], { stdio: 'pipe' });
    t.after(() => child.kill());
    let log = '';
    child.stdout.on('data', chunk => { log += chunk; });
    child.stderr.on('data', chunk => { log += chunk; });
    const done = new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
    });
    child.stdin.end(events.map(event => JSON.stringify(event)).join('\n') + '\n');
    assert.equal(await done, 0, log);
    assert.match(log, /自动课件处理已关闭/);
    const files = (await readdir(output)).filter(name => name.endsWith('.jpg'));
    assert.equal(files.length, 3, log);
    assert.equal((await readdir(join(output, '.workbench-inbox'))).filter(name => name.endsWith('.json')).length, 3);
    for (const name of files) assert.deepEqual(await readFile(join(output, name)), jpeg);
});
