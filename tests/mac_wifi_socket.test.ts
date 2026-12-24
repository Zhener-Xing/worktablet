import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir, type NetworkInterfaceInfo } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { execFileSync } from 'node:child_process';
import { bindMacWifiSocket } from '../src/worktablet/mac_wifi_socket.ts';
import { localAddresses, startWifiTransport } from '../src/worktablet/wifi_transport.ts';

test('Darwin retains IP_BOUND_IF on the Node socket after the helper exits',
    { skip: process.platform !== 'darwin' }, async t => {
        const python = process.env.WORKTABLET_PYTHON ?? 'python3';
        const server = createServer();
        assert.equal(bindMacWifiSocket(server, python), null);
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '127.0.0.1', resolve);
        });
        t.after(() => { server.close(); });
        const ports = execFileSync('/usr/sbin/networksetup', ['-listallhardwareports'], { encoding: 'utf8' });
        const name = ports.match(/: (?:Wi-Fi|AirPort)\r?\n[^:]+: (en\d+)\b/)?.[1];
        if (!name) return t.skip('No physical Wi-Fi adapter');
        assert.equal(bindMacWifiSocket(server, python), name);
        const fd = (server as typeof server & { _handle: { fd: number } })._handle.fd;
        const readback = execFileSync(python, ['-I', '-S', '-c',
            'import socket; s=socket.socket(fileno=3); print(socket.if_indextoname(s.getsockopt(socket.IPPROTO_IP,25)))'],
            { stdio: ['ignore', 'pipe', 'ignore', fd], encoding: 'utf8' });
        assert.equal(readback.trim(), name);
    });

test('only provision the selected Wi-Fi adapter even with a tunnel, Ethernet and a link-local IP', () => {
    const ipv4 = (address: string) => ({ family: 'IPv4', internal: false, address }) as NetworkInterfaceInfo;
    const nets = {
        en0: [ipv4('192.168.0.2')], utun7: [ipv4('10.10.1.3')],
        en4: [ipv4('172.20.10.3'), ipv4('169.254.1.2')],
    };
    assert.deepEqual(localAddresses('en4', nets), ['172.20.10.3']);
    assert.deepEqual(localAddresses('utun7', nets), []);
    assert.deepEqual(localAddresses('en6', nets), []);
    assert.deepEqual(localAddresses(null, nets), []);
    assert.deepEqual(localAddresses(undefined, nets), ['192.168.0.2', '172.20.10.3']);
});

test('failed Wi-Fi binding publishes BLE-only config and retains local status with no credentials', async t => {
    const output = await mkdtemp(join(tmpdir(), 'worktablet-interface-'));
    await writeFile(join(output, '.wifi-settings.json'), JSON.stringify({
        enabled: true, ssid: 'demo', password: 'test-only-password',
    }));
    const transport = await startWifiTransport({
        output, setupPort: 0, wifiPort: 0, connected: () => true,
        bindWifi(server) { assert.ok(server.listening); return null; },
        receive: async () => assert.fail(), receiveAudio: async () => assert.fail(),
    });
    t.after(async () => { await transport.close(); await rm(output, { recursive: true, force: true }); });
    const peer = {device: 'fake', session: 'test'};
    await transport.setPeer(peer);
    const published = JSON.parse(await readFile(transport.sessionPath, 'utf8'));
    assert.deepEqual(published.peer, peer);
    assert.equal(published.payload, '0100');
    const status = await (await fetch(`http://127.0.0.1:${transport.setupPort}/status`)).json() as Record<string, unknown>;
    assert.equal(status.status, 'interface_unavailable');
    assert.equal(status.wifiInterface, null);
    assert.deepEqual(status.addresses, []);
    assert.ok(!JSON.stringify(status).includes('test-only-password'));
});
