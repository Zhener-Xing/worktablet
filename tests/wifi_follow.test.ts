import test from 'node:test';
import assert from 'node:assert/strict';
import { createFollower, networkFrom, watchWifiReturn } from '../src/worktablet/wifi_follow.ts';
import type { MacWifiCredentials } from '../src/worktablet/mac_wifi.ts';
const personal = { ssid: 'mobile', security: 4 };
const campus = { ssid: 'campus', security: 0 };
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

test('same hotspot: only retry the board once when the route actually returns to its Wi-Fi adapter', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const sequence = ['utun7', 'utun7', undefined, 'en0'];
    let retries = 0, calls = 0;
    watchWifiReturn('172.20.10.4', 'en0', async ip => {
        assert.equal(ip, '172.20.10.4');
        return sequence[calls++];
    }, () => true, () => retries++);
    await tick();
    for (const delay of [3000, 6000, 12000, 60000]) {
        t.mock.timers.tick(delay);
        await tick();
        assert.equal(retries, calls < 4 ? 0 : 1);
    }
    assert.equal(calls, 4);
});

test('no radio retry for a direct path, unrelated adapter, invalid address or a stale BLE/network session', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let calls = 0, retries = 0, current = true;
    for (const [ip, name] of [['192.168.1.3','en0'], ['192.168.1.4','en2'], ['not-an-ip','utun9']]) {
        watchWifiReturn(ip, 'en0', async () => { calls++; return name; }, () => true, () => retries++);
    }
    watchWifiReturn('172.20.10.4', 'en0', async () => {
        if (++calls === 3) return 'utun7';
        current = false;
        return 'en0';
    }, () => current, () => retries++);
    await tick();
    t.mock.timers.tick(3000); await tick();
    t.mock.timers.tick(60000); await tick();
    assert.equal(calls, 4);
    assert.equal(retries, 0);
});

test('switch Wi-Fi on the bound session, revoke stale settings, reuse credentials and avoid repeated probes', () => {
    const updates: unknown[] = [];
    const saved = { ssid: 'mobile', password: 'bf'.repeat(32) };
    const f = createFollower(saved, async () => { throw Error(); }, v => updates.push(v));
    f.observe(personal); assert.equal(updates.length, 0);
    f.observe(personal,'one'); f.observe(personal,'one');
    assert.deepEqual(updates,[undefined, saved]);
    f.observe(campus,'one'); assert.deepEqual(updates.at(-1),{ ssid: 'campus', password: '' });
    f.observe(undefined,'one'); assert.equal(updates.at(-1),undefined);
    f.observe(personal,'two'); assert.deepEqual(updates.at(-1),saved);
    assert.equal(networkFrom({state:'associated',ssid:'other',security:7}),undefined);
    assert.equal(networkFrom({state:'associated',ssid:'',security:0}),undefined);
});
test('late keychain replies do not cross networks or connections and denied requests do not loop', async () => {
    let done!: (value: MacWifiCredentials) => void, calls = 0;
    const applied: string[] = [];
    const f = createFollower(undefined, async () => {
        if (++calls > 1) throw Error();
        return new Promise(resolve => { done = resolve; });
    }, v => { if (v) applied.push(v.ssid); });
    f.observe(personal,'one'); f.observe(personal,'one'); f.observe(campus,'two');
    done({ ssid: 'mobile', security: 'personal', password: 'test-only', band: 1 }); await tick();
    assert.deepEqual(applied,['campus']);
    f.observe(personal,'two'); await tick(); f.observe(personal,'two'); await tick();
    assert.equal(calls,2); assert.equal(f.state(),'unavailable');
    assert.deepEqual(applied,['campus']);
});
