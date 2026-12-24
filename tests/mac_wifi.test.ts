import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseMacWifiResult, readMacWifi, MacWifiError } from '../src/worktablet/mac_wifi.ts';
import { startWifiTransport } from '../src/worktablet/wifi_transport.ts';

const network = { ssid: 'Test campus', password: 'test-only-password', security: 'personal' as const, band: 2 };

test('current Wi-Fi import validates credentials and never reflects native error content', () => {
    assert.deepEqual(parseMacWifiResult(network), network);
    assert.equal(parseMacWifiResult({ ...network, password: '0aBF'.repeat(16) }).password, '0aBF'.repeat(16));
    assert.deepEqual(parseMacWifiResult({ ...network, security: 'open', password: '' }), { ...network, security: 'open', password: '' });
    for (const value of [null, {}, { ...network, ssid: '南'.repeat(11) }, { ...network, security: 'enterprise' },
        { ...network, password: '' }, { ...network, security: 'open' }, { ...network, band: '2' },
        { ...network, password: 'x'.repeat(64) }, { ...network, password: 'a'.repeat(65) }, { error: network.password }]) {
        assert.throws(() => parseMacWifiResult(value), error => error instanceof Error && !error.message.includes(network.password));
    }
});

test('raw PSK stays disabled for old firmware and is sent only after current-session capability confirmation', async t => {
    const output = await mkdtemp(join(tmpdir(), 'worktablet-psk-capability-'));
    const peer = { device: 'test-glasses', session: 'current' };
    const psk = 'AB01'.repeat(16);
    const transport = await startWifiTransport({ output, setupPort: 0, wifiPort: 0, connected: () => true,
        receive: async () => {}, receiveAudio: async () => { throw Error('not used'); },
        readCurrentWifi: async () => ({ ...network, password: psk }),
    });
    t.after(async () => { await transport.close(); await rm(output, { recursive: true, force: true }); });
    await transport.setPeer(peer);
    const base = `http://127.0.0.1:${transport.setupPort}`;
    const response = await fetch(base + '/import-current', { method: 'POST',
        headers: { Origin: base, 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(response.status, 200);
    assert.ok(!(await response.text()).includes(psk));
    const stored = () => readFile(transport.sessionPath, 'utf8').then(JSON.parse);
    assert.equal((await stored()).payload, '0100');
    const status = await (await fetch(base + '/status')).json() as { status: string };
    assert.equal(status.status, 'firmware_update_required');
    transport.update({ peerSession: 'old', state: 'disabled', psk64: true });
    assert.equal((await stored()).payload, '0100');
    transport.update({ peerSession: 'current', state: 'disabled', psk64: true });
    let value = await stored();
    for (let i = 0; i < 30 && value.payload === '0100'; i++) {
        await new Promise(r => setTimeout(r, 5)); value = await stored();
    }
    const payload = Buffer.from(value.payload, 'hex');
    assert.equal(payload[1], 1); assert.equal(payload[3], 64);
    assert.equal(payload.subarray(-64).toString(), psk);
    transport.update({ peerSession: 'current', state: 'provisioning' });
    // Wait for queued publishing without resetting the current peer.
    await transport.setPeer(peer);
    assert.equal((await stored()).payload, value.payload);
    const progress = await (await fetch(base + '/status')).json() as { status: string };
    assert.equal(progress.status, 'provisioning');
    await transport.setPeer({ ...peer, session: 'new' });
    assert.equal((await stored()).payload, '0100');
});

test('native callback accepts only the one-use token and rejects browser-origin requests', { timeout: 5000 }, async () => {
    let url = '';
    const result = await readMacWifi({ launch: async (port, token) => {
        url = `http://127.0.0.1:${port}/result`;
        const send = (authorization: string, origin?: string) => fetch(url, { method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: authorization, ...(origin ? { Origin: origin } : {}) },
            body: JSON.stringify(network) });
        assert.equal((await send('Bearer wrong')).status, 403);
        assert.equal((await send(`Bearer ${token}`, 'https://example.org')).status, 403);
        assert.equal((await send(`Bearer ${token}`)).status, 204);
    } });
    assert.deepEqual(result, network);
    await assert.rejects(fetch(url));
});

test('native cancellation, malformed result and timeout fail without exposing credentials', { timeout: 5000 }, async () => {
    for (const payload of [{ error: 'keychain_denied' }, { password: network.password }, { error: network.password }]) {
        await assert.rejects(readMacWifi({ launch: async (port, token) => {
            await fetch(`http://127.0.0.1:${port}/result`, { method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(payload) });
        } }), error => error instanceof MacWifiError && !error.message.includes(network.password));
    }
    await assert.rejects(readMacWifi({ timeoutMs: 30, launch: () => new Promise(() => {}) }), /超时/);
});

test('current Wi-Fi endpoint saves privately, returns no password and rejects cross-origin or stale imports', { timeout: 10000 }, async t => {
    const output = await mkdtemp(join(tmpdir(), 'worktablet-current-wifi-'));
    let release: (() => void) | undefined;
    let fail = false;
    let calls = 0;
    const transport = await startWifiTransport({ output, setupPort: 0, wifiPort: 0, connected: () => false,
        receive: async () => {}, receiveAudio: async () => { throw Error('not used'); },
        readCurrentWifi: async () => { calls++; await new Promise<void>(resolve => { release = resolve; });
            if (fail) throw new MacWifiError('keychain_denied'); return network; },
    });
    t.after(async () => { await transport.close(); await rm(output, { recursive: true, force: true }); });
    const base = `http://127.0.0.1:${transport.setupPort}`;
    const post = (path: string, data = {}, origin = base) => fetch(base + path, { method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
    assert.equal((await post('/import-current', {}, 'https://example.org')).status, 403);
    assert.equal(calls, 0);
    const waitStart = async (count: number) => { for (let n = 0; n < 100 && calls < count; n++) await new Promise(r => setTimeout(r, 5)); assert.equal(calls, count); };
    const imported = post('/import-current'); await waitStart(1);
    assert.equal((await post('/import-current')).status, 409);
    release!(); const response = await imported; assert.equal(response.status, 200);
    assert.ok(!(await response.text()).includes(network.password));
    const settings = join(output, '.wifi-settings.json');
    assert.equal(JSON.parse(await readFile(settings, 'utf8')).password, network.password);
    assert.equal((await stat(settings)).mode & 0o777, 0o600);
    assert.ok(!(await (await fetch(base + '/status')).text()).includes(network.password));
    fail = true;
    const cancelled = post('/import-current'); await waitStart(2); release!();
    assert.equal((await cancelled).status, 400);
    assert.equal(JSON.parse(await readFile(settings, 'utf8')).ssid, network.ssid);
    fail = false;
    const stale = post('/import-current'); await waitStart(3);
    assert.equal((await post('/configure', { enabled: false, ssid: 'Manual', password: '' })).status, 200);
    release!(); assert.equal((await stale).status, 409);
    assert.equal(JSON.parse(await readFile(settings, 'utf8')).ssid, 'Manual');
});
