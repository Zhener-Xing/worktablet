import assert from 'node:assert/strict';
import test from 'node:test';
import { request, Agent } from 'node:https';
import { createHash, randomBytes } from 'node:crypto';
import { readFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AddressInfo } from 'node:net';
import { createPhotoDelivery, createWifiPhotoServer, createWifiReceiverBinding, encodeWifiConfig, validateSettings, TLS_CIPHERS,
    MAX_JPEG } from '../src/worktablet/wifi_transport.ts';
import { createAudioStore } from '../src/worktablet/audio_recording.ts';
import { recording } from './fixtures/recording.ts';

test('配网限制字节数、地址和普通 Wi-Fi 密码，不把校园账号当网络密码', () => {
    const settings = { enabled: true, ssid: 'NJU-WLAN', password: '' };
    const key = Buffer.alloc(32, 7);
    const encoded = encodeWifiConfig(settings, ['10.53.42.22'], 17865, key);
    assert.equal(encoded.length, 52);
    assert.deepEqual([...encoded.subarray(0, 8)], [1, 1, 8, 0, 201, 69, 1, 0]);
    assert.deepEqual(encoded.subarray(8, 40), key);
    assert.deepEqual([...encoded.subarray(40, 44)], [10, 53, 42, 22]);
    assert.equal(encoded.subarray(44).toString(), 'NJU-WLAN');
    for (const password of ['short', '密码密码密码', '1234567\n', 'x'.repeat(64), 'a'.repeat(65)]) {
        assert.throws(() => validateSettings({ ...settings, password }));
    }
    for (const hosts of [[], ['127.0.0.1'], ['224.0.0.1'], ['169.254.0.1'], ['example.org']]) {
        assert.throws(() => encodeWifiConfig(settings, hosts, 17865, key));
    }
    assert.throws(() => validateSettings({ ...settings, ssid: '南'.repeat(11) }));
    const psk = 'aB09'.repeat(16);
    const raw = encodeWifiConfig({ ...settings, password: psk }, ['10.53.42.22'], 17865, key);
    assert.equal(raw[3], 64);
    assert.equal(raw.subarray(52).toString(), psk);
    assert.deepEqual(encodeWifiConfig({ ...settings, enabled: false }, [], 17865, key), Buffer.from([1, 0]));
});

test('Wi-Fi ACK 丢失后同 ID 蓝牙回退只保存一次，保存失败可重试', async () => {
    const photo = Buffer.from([255, 216, 42, 255, 217]);
    const id = '01'.repeat(16);
    let saves = 0, release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const deliver = createPhotoDelivery(async () => { saves++; await gate; });
    const wifi = deliver(photo, id, 'wifi');
    const ble = deliver(photo, id, 'ble');
    await Promise.resolve(); assert.equal(saves, 1); release();
    await Promise.all([wifi, ble]);
    await assert.rejects(deliver(Buffer.from([255, 216, 43, 255, 217]), id, 'wifi'));
    let attempt = 0;
    const retry = createPhotoDelivery(async () => { if (++attempt === 1) throw Error('disk full'); });
    await assert.rejects(retry(photo, id, 'wifi'));
    await retry(photo, id, 'ble'); assert.equal(attempt, 2);
});

test('TLS-PSK 校验完整 JPEG 后才 ACK；拒绝错误密钥、摘要和超限数据', { timeout: 12000 }, async t => {
    const key = randomBytes(32), photo = await readFile(new URL('./fixtures/sample.jpg', import.meta.url));
    let saves = 0, probes = 0;
    const receive = createPhotoDelivery(async bytes => { assert.deepEqual(bytes, photo); saves++; });
    const server = createWifiPhotoServer({ session: () => ({ id: 'test-session', key }), receive, onProbe: () => probes++ });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    const port = (server.address() as AddressInfo).port;
    const send = (path: string, bytes: Buffer, headers: Record<string, string> = {}, psk = key, identity = "worktablet-v1") => new Promise<number>((resolve, reject) => {
        const agent = new Agent({
            pskCallback: () => ({ identity, psk }), rejectUnauthorized: false,
            ciphers: TLS_CIPHERS, minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2',
        });
        const req = request({ host: '127.0.0.1', port, path, method: 'POST', agent, timeout: 2500,
            headers: { 'Content-Length': String(bytes.length), 'Content-Type': 'image/jpeg', ...headers },
        }, response => { response.resume(); response.on('end', () => { agent.destroy(); resolve(response.statusCode!); }); });
        req.on('error', error => { agent.destroy(); reject(error); });
        req.on('timeout', () => req.destroy(Error('timeout'))); req.end(bytes);
    });
    assert.equal(await send('/v1/probe', Buffer.alloc(0)), 204); assert.equal(probes, 1);
    const headers = { 'X-Worktablet-Id': '12'.repeat(16), 'X-Worktablet-SHA256': createHash('sha256').update(photo).digest('hex') };
    assert.equal(await send('/v1/photo', photo, headers), 204);
    assert.equal(await send('/v1/photo', photo, headers), 204); assert.equal(saves, 1);
    // Existing glasses can upload to the new receiver before a firmware update.
    const legacy = { 'X-WorkGlass-Id': headers['X-Worktablet-Id'], 'X-WorkGlass-SHA256': headers['X-Worktablet-SHA256'] };
    assert.equal(await send('/v1/photo', photo, legacy, key, 'workglass-v1'), 204);
    assert.equal(saves, 1);
    assert.equal(await send('/v1/photo', photo, { ...headers, 'X-Worktablet-SHA256': '0'.repeat(64) }), 400);
    // Oversized Content-Length is rejected before the body is consumed. The
    // peer may close while Node is still writing, yielding EPIPE/ECONNRESET
    // instead of delivering the 400 response; neither may acknowledge/save it.
    try {
        assert.equal(await send('/v1/photo', Buffer.alloc(MAX_JPEG+1), headers), 400);
    } catch (error) {
        assert.ok(['EPIPE', 'ECONNRESET'].includes((error as NodeJS.ErrnoException).code ?? ''));
    }
    assert.equal(await send('/v1/photo', photo, { ...headers, 'X-Worktablet-Id': '../../file' }), 400);
    await assert.rejects(send('/v1/probe', Buffer.alloc(0), {}, randomBytes(32)));
    assert.equal(saves, 1);
});

test('接收凭据只属于当前蓝牙连接；断线和同设备重连都会撤销旧密钥', () => {
    let connected = true;
    const binding = createWifiReceiverBinding(() => connected);
    assert.equal(binding.current(), undefined);
    binding.set({ device: 'glasses', session: 'one' });
    const first = binding.current()!, original = Buffer.from(first.key);
    assert.equal(binding.set({ device: 'glasses', session: 'one' }), false);
    assert.equal(binding.current(), first);
    connected = false;
    assert.equal(binding.current(), undefined);
    assert.equal(binding.peer(), undefined);
    binding.set();
    assert.ok(first.key.every(x => x === 0));
    connected = true;
    binding.set({ device: 'glasses', session: 'two' });
    assert.notEqual(binding.current()!.id, first.id);
    assert.notDeepEqual(binding.current()!.key, original);
});

for (const kind of ['photo', 'audio']) test(`${kind}：蓝牙换接收会话后拒绝旧 TLS 密钥及已经开始上传的旧连接`, { timeout: 12000 }, async t => {
    const binding = createWifiReceiverBinding(() => true);
    binding.set({ device: 'glasses', session: 'one' });
    const firstKey = Buffer.from(binding.current()!.key);
    const photo = kind === 'audio' ? recording() : await readFile(new URL('./fixtures/sample.jpg', import.meta.url));
    let saves = 0;
    const server = createWifiPhotoServer({ session: binding.current, receive: async () => { saves++; },
        receiveAudio: async () => { saves++; } });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    const port = (server.address() as AddressInfo).port;
    const headers = { 'Content-Length': String(photo.length), 'Content-Type': kind === 'audio' ? 'audio/wav' : 'image/jpeg',
        'X-Worktablet-Id': '34'.repeat(16), 'X-Worktablet-SHA256': createHash('sha256').update(photo).digest('hex') };
    const begin = (psk: Buffer) => {
        const agent = new Agent({ pskCallback: () => ({ identity: 'worktablet-v1', psk }), rejectUnauthorized: false,
            ciphers: TLS_CIPHERS, minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' });
        let resolve!: (status: number) => void, reject!: (error: Error) => void;
        const result = new Promise<number>((yes, no) => { resolve = yes; reject = no; });
        const req = request({ host: '127.0.0.1', port, path: `/v1/${kind}`, method: 'POST', agent, headers, timeout: 2000 }, res => {
            res.resume(); res.on('end', () => { agent.destroy(); resolve(res.statusCode!); });
        });
        req.on('error', error => { agent.destroy(); reject(error); });
        req.on('timeout', () => req.destroy(Error('timeout')));
        return { req, result };
    };
    const bodyStarted = new Promise<void>(resolve => server.once('request', request => request.once('data', () => resolve())));
    const old = begin(firstKey);
    old.req.write(photo.subarray(0, 4));
    await bodyStarted;
    binding.set({ device: 'glasses', session: 'two' });
    old.req.end(photo.subarray(4));
    assert.equal(await old.result, 403);
    assert.equal(saves, 0);
    const stale = begin(firstKey);
    const rejected = assert.rejects(stale.result);
    stale.req.end(photo);
    await rejected;
    const current = begin(binding.current()!.key);
    current.req.end(photo);
    assert.equal(await current.result, 204);
    assert.equal(saves, 1);
    binding.set();
    const disconnected = begin(firstKey);
    const refused = assert.rejects(disconnected.result);
    disconnected.req.end(photo);
    await refused;
    assert.equal(saves, 1);
});

test('完整20秒录音经TLS保存本机WAV后才ACK，重传不重复保存，拒绝坏录音且不进入照片处理', { timeout: 12000 }, async t => {
    const output = await mkdtemp(join(tmpdir(), 'worktablet-wifi-audio-'));
    const key = randomBytes(32), wav = recording(), id = '56'.repeat(16);
    const save = createAudioStore(output);
    let release!: () => void, entered!: () => void, photoCalls = 0, audioCalls = 0;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const received = new Promise<void>(resolve => { entered = resolve; });
    const server = createWifiPhotoServer({ session: () => ({ id: 'audio-session', key }),
        receive: async () => { photoCalls++; },
        receiveAudio: async (bytes, recordingId) => { audioCalls++; entered(); await gate; await save(bytes, recordingId); },
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => { release(); server.closeAllConnections(); server.close(); await rm(output, { recursive: true, force: true }); });
    const port = (server.address() as AddressInfo).port;
    const send = (bytes: Buffer, type = 'audio/wav', digest = createHash('sha256').update(bytes).digest('hex')) => new Promise<number>((resolve, reject) => {
        const agent = new Agent({ pskCallback: () => ({ identity: 'worktablet-v1', psk: key }), rejectUnauthorized: false,
            ciphers: TLS_CIPHERS, minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' });
        const req = request({ host: '127.0.0.1', port, path: '/v1/audio', method: 'POST', agent, timeout: 2500,
            headers: { 'Content-Length': String(bytes.length), 'Content-Type': type,
                'X-Worktablet-Id': id, 'X-Worktablet-SHA256': digest } }, res => {
            res.resume(); res.on('end', () => { agent.destroy(); resolve(res.statusCode!); });
        });
        req.on('error', error => { agent.destroy(); reject(error); });
        req.on('timeout', () => req.destroy(Error('timeout'))); req.end(bytes);
    });
    let acked = false;
    const first = send(wav).then(status => { acked = true; return status; });
    await received;
    assert.equal(acked, false);
    assert.deepEqual(await readdir(output), []);
    release();
    assert.equal(await first, 204);
    assert.deepEqual(await readFile(join(output, 'audio', `wifi-${id}.wav`)), wav);
    assert.equal(await send(wav), 204);
    assert.deepEqual(await readdir(join(output, 'audio')), [`wifi-${id}.wav`]);
    const bad = Buffer.from(wav); bad.writeUInt32LE(44100, 24);
    assert.equal(await send(bad), 400);
    // Invalid MIME is rejected before consuming this large body, just like an oversized request.
    try { assert.equal(await send(wav, 'image/jpeg'), 400); }
    catch (error) { assert.ok(['EPIPE', 'ECONNRESET'].includes((error as NodeJS.ErrnoException).code ?? '')); }
    assert.equal(await send(wav, 'audio/wav', '0'.repeat(64)), 400);
    try { assert.equal(await send(recording(320001)), 400); }
    catch (error) { assert.ok(['EPIPE', 'ECONNRESET'].includes((error as NodeJS.ErrnoException).code ?? '')); }
    assert.equal(photoCalls, 0);
    assert.equal(audioCalls, 2);
});
