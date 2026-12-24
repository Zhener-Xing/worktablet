import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { isIPv4 } from 'node:net';
import { isRawWifiPsk, isWifiCredential } from './wifi_credentials.ts';
import type { MacWifiCredentials } from './mac_wifi.ts';

export type Network = { ssid: string; security: number };
export type ReturnLookup = (ip: string) => Promise<string | undefined>;

// A failed handshake disables Wi-Fi on the board until it receives a new
// configuration. The SSID and the BLE session can both stay unchanged when
// the return path recovers. Observe the Mac only; don't keep waking the radio.
export function watchWifiReturn(ip: string, wifi: string, lookup: ReturnLookup,
    current: () => boolean, retry: () => void) {
    if (!isIPv4(ip) || !/^en\d+$/.test(wifi)) return;
    let diverted = false, delay = 3000, misses = 0;
    async function check() {
        if (!current()) return;
        const name = await lookup(ip).catch(() => undefined);
        if (!current()) return;
        if (name === wifi) {
            if (diverted) retry();
            return;
        }
        if (name) {
            if (!/^utun\d+$/.test(name)) return;
            diverted = true;
            misses = 0;
        } else if (++misses >= 3) return;
        setTimeout(check, delay).unref();
        delay = Math.min(delay * 2, 30000);
    }
    void check();
}
type Profile = { ssid: string; password: string };
export function networkFrom(value: Record<string, unknown>): Network | undefined {
    if (value.state !== 'associated' || typeof value.ssid !== 'string' || !value.ssid ||
        Buffer.byteLength(value.ssid) > 32 || /[\x00-\x1f\x7f]/.test(value.ssid) ||
        ![0, 2, 3, 4, 5, 11, 13].includes(value.security as number)) return;
    return { ssid: value.ssid, security: Number(value.security) };
}

// Invalidate the old configuration before awaiting an authorization dialog.
// A credential belongs only to the network and BLE session that requested it.
export function createFollower(saved: Profile | undefined, read: () => Promise<MacWifiCredentials>,
    apply: (profile?: Profile) => void) {
    let current = '', generation = 0, state = 'waiting', inFlight = false;
    const cache = new Map<string, string>();
    if (saved?.password) cache.set(saved.ssid, saved.password);
    function observe(network?: Network, session?: string) {
        const key = network && session ? JSON.stringify([session, network.ssid, network.security]) : '';
        if (current === key && state !== 'waiting') return;
        if (key !== current) { generation++; current = key; apply(); }
        if (!network || !session) { state = 'waiting'; return; }
        const { ssid, security } = network;
        const password = security === 0 ? '' : cache.get(ssid);
        if (password !== undefined && !(security === 11 && isRawWifiPsk(password))) {
            state = 'following'; apply({ ssid, password }); return;
        }
        if (inFlight) { state = 'waiting'; return; }
        const started = generation;
        state = 'authorizing'; inFlight = true;
        void read().then(result => {
            if (started !== generation) return;
            if (result.ssid !== ssid || result.security !== 'personal' || !result.password ||
                !isWifiCredential(result.password) || (security === 11 && isRawWifiPsk(result.password))) {
                state = 'unavailable'; return;
            }
            cache.set(ssid, result.password);
            state = 'following'; apply({ ssid, password: result.password });
        }).catch(() => { if (started === generation) state = 'unavailable'; })
          .finally(() => { inFlight = false; });
    }
    return { observe, state: () => state };
}

export function startMonitor(port: number, offline: () => void) {
    const app = fileURLToPath(new URL('../../dist/worktablet WiFi Import.app', import.meta.url));
    let token = '', closed = false, last = 0, restart: NodeJS.Timeout | undefined;
    function launch() {
        if (closed) return;
        token = randomBytes(32).toString('hex');
        const instance = token;
        last = Date.now();
        execFile('/usr/bin/open', ['-g', '-n', '-W', app, '--args', '--port', String(port), '--token', token, '--watch'],
            { maxBuffer: 4096 }, () => {
                if (closed || instance !== token) return;
                token = ''; offline(); restart = setTimeout(launch, 12000);
            });
    }
    launch();
    const timer = setInterval(() => {
        if (token && Date.now() - last > 20000) {
            token = ''; offline(); launch();
        }
    }, 4000);
    return {
        accept(auth?: string) {
            if (!token || auth !== 'Bearer ' + token) return false;
            last = Date.now(); return true;
        },
        close() { closed = true; token = ''; clearInterval(timer); clearTimeout(restart); },
    };
}
