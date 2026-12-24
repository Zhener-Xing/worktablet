import { createServer as createHttpsServer } from 'node:https';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { readFile, writeFile, rename, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { isIP } from 'node:net';
import { MAX_WAV_BYTES, validateRecording, type SavedAudio } from './audio_recording.ts';
import { readMacWifi, MacWifiError, type MacWifiCredentials } from './mac_wifi.ts';
import { isWifiCredential, isRawWifiPsk } from './wifi_credentials.ts';
import { createFollower, networkFrom, startMonitor, watchWifiReturn, type ReturnLookup } from './wifi_follow.ts';

export const WIFI_PORT = 17865;
export const SETUP_PORT = 17864;
export const MAX_JPEG = 512 * 1024;
export const TLS_CIPHERS = 'PSK-AES128-GCM-SHA256';
export type WifiSettings = { enabled: boolean; ssid: string; password: string };
export type BlePeer = { device: string; session: string };
type ReceiverSession = { id: string; key: Buffer };
const defaults: WifiSettings = { enabled: false, ssid: 'NJU-WLAN', password: '' };

// A network address is not an identity. Only the current BLE connection gets
// this session's key; reconnecting (even to the same board) rotates it.
export function createWifiReceiverBinding(connected: () => boolean) {
    let peer: BlePeer | undefined, session: ReceiverSession | undefined;
    return {
        set(next?: BlePeer): boolean {
            if (next && (!next.device || !next.session || next.device.length > 128 || next.session.length > 128)) {
                throw new Error('蓝牙连接标识无效');
            }
            if (peer?.device === next?.device && peer?.session === next?.session) return false;
            session?.key.fill(0);
            peer = next ? { ...next } : undefined;
            session = next ? { id: randomUUID(), key: randomBytes(32) } : undefined;
            return true;
        },
        peer: () => connected() && peer ? { ...peer } : undefined,
        current: () => connected() ? session : undefined,
    };
}

export function validateSettings(value: unknown): WifiSettings {
    if (!value || typeof value !== 'object') throw new Error('配置格式不正确');
    const v = value as Record<string, unknown>;
    if (typeof v.enabled !== 'boolean' || typeof v.ssid !== 'string' || typeof v.password !== 'string' ||
        Buffer.byteLength(v.ssid) < 1 || Buffer.byteLength(v.ssid) > 32 || /[\x00-\x1f\x7f]/.test(v.ssid) ||
        !isWifiCredential(v.password)) {
        throw new Error('网络名称需为 1–32 字节；普通 Wi-Fi 密码为 8–63 个可打印字符，或64位十六进制密钥，开放网络留空');
    }
    return { enabled: v.enabled, ssid: v.ssid, password: v.password };
}

export function localAddresses(wifiInterface?: string | null, interfaces = networkInterfaces()): string[] {
    // null means binding failed. Never advertise an unscoped address in that case.
    if (wifiInterface === null) return [];
    return Object.entries(interfaces).filter(([name]) =>
        (wifiInterface === undefined || name === wifiInterface) && /^(en\d+|eth\d+|wlan\d+|wl\w+)$/.test(name))
        .sort(([a], [b]) => a.localeCompare(b)).flatMap(([, entries]) => entries ?? [])
        .filter(e => e.family === 'IPv4' && !e.internal && !e.address.startsWith('169.254.'))
        .map(e => e.address).slice(0, 4);
}

export function encodeWifiConfig(settings: WifiSettings, hosts: string[], port: number, key: Buffer): Buffer {
    validateSettings(settings);
    if (!settings.enabled) return Buffer.from([1, 0]);
    if (!hosts.length || hosts.length > 4 || hosts.some(ip => isIP(ip) !== 4 ||
        /^(0\.|127\.|169\.254\.)/.test(ip) || Number(ip.split('.')[0]) >= 224) ||
        !Number.isInteger(port) || port < 1 || port > 65535 || key.length !== 32 || key.every(x => !x)) {
        throw new Error('没有可用的局域网接收地址');
    }
    const ssid = Buffer.from(settings.ssid), password = Buffer.from(settings.password);
    const header = Buffer.from([1, 1, ssid.length, password.length, port & 255, port >> 8, hosts.length, 0]);
    return Buffer.concat([header, key, Buffer.from(hosts.flatMap(ip => ip.split('.').map(Number))), ssid, password]);
}

export async function atomicPrivateJson(path: string, value: unknown) {
    const temp = `${path}.${randomUUID()}.tmp`;
    await writeFile(temp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    await rename(temp, path);
    await chmod(path, 0o600);
}

export function createPhotoDelivery(save: (photo: Buffer, transport: string) => Promise<void>) {
    const seen = new Map<string, { digest: string; result: Promise<void> }>();
    return async (photo: Buffer, id: string | undefined, transport: string) => {
        if (photo.length < 4 || photo.length > MAX_JPEG || photo.readUInt16BE(0) !== 0xffd8 ||
            photo.readUInt16BE(photo.length - 2) !== 0xffd9) throw new Error('JPEG 不完整或超过大小限制');
        if (id !== undefined && !/^[0-9a-f]{32}$/.test(id)) throw new Error('照片编号无效');
        const digest = createHash('sha256').update(photo).digest('hex');
        if (id && seen.has(id)) {
            const existing = seen.get(id)!;
            if (existing.digest !== digest) throw new Error('同一照片编号的数据不一致');
            await existing.result;
            return;
        }
        const result = Promise.resolve().then(() => save(photo, transport));
        if (id) seen.set(id, { digest, result });
        try { await result; }
        catch (error) { if (id) seen.delete(id); throw error; }
        // One board sends one photo at a time. Retain bounded IDs across ACK loss and BLE fallback.
        while (seen.size > 64) seen.delete(seen.keys().next().value!);
    };
}

async function body(request: IncomingMessage, limit: number): Promise<Buffer> {
    const declared = request.headers['content-length'];
    if (typeof declared !== 'string' || !/^\d+$/.test(declared) || Number(declared) > limit ||
        request.headers['transfer-encoding']) throw new Error('Invalid length');
    const chunks: Buffer[] = [];
    let count = 0;
    for await (const chunk of request) {
        count += chunk.length;
        if (count > limit || count > Number(declared)) throw new Error('Too large');
        chunks.push(chunk);
    }
    if (count !== Number(declared)) throw new Error('Truncated');
    return Buffer.concat(chunks);
}

export function createWifiPhotoServer(options: {
    session: () => ReceiverSession | undefined;
    receive: (photo: Buffer, id: string, transport: string) => Promise<void>;
    receiveAudio?: (audio: Buffer, id: string) => Promise<void>;
    onProbe?: () => void;
}) {
    const authorized = new WeakMap<object, string>();
    const server = createHttpsServer({
        pskCallback: (socket, identity) => {
            const session = options.session();
            if (!session || !(identity === 'worktablet-v1' || identity === 'workglass-v1')) return null;
            authorized.set(socket, session.id);
            return session.key;
        },
        ciphers: TLS_CIPHERS, minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2',
        handshakeTimeout: 3000,
    }, (request, response) => {
        void (async () => {
            response.setHeader('Connection', 'close');
            const sessionId = authorized.get(request.socket);
            const allowed = () => sessionId !== undefined && options.session()?.id === sessionId;
            if (!allowed()) { response.writeHead(403).end(); return; }
            if (request.method !== 'POST') { response.writeHead(405).end(); return; }
            if (request.url === '/v1/probe') {
                await body(request, 0);
                if (!allowed()) { response.writeHead(403).end(); return; }
                options.onProbe?.();
                response.writeHead(204).end();
                return;
            }
            const isAudio = request.url === '/v1/audio';
            if (request.url !== '/v1/photo' && !isAudio) { response.writeHead(404).end(); return; }
            if (isAudio && !options.receiveAudio) { response.writeHead(404).end(); return; }
            // Previously paired glasses may still run the original firmware.
            const prefix = request.headers['x-worktablet-id'] === undefined ? 'x-workglass-' : 'x-worktablet-';
            const id = request.headers[prefix + 'id'], digest = request.headers[prefix + 'sha256'];
            if (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id) || typeof digest !== 'string' ||
                !/^[0-9a-f]{64}$/.test(digest) || request.headers['content-type'] !== (isAudio ? 'audio/wav' : 'image/jpeg')) {
                response.writeHead(400).end(); return;
            }
            const started = performance.now();
            const photo = await body(request, isAudio ? MAX_WAV_BYTES : MAX_JPEG);
            const elapsed = Math.round(performance.now() - started);
            if (!allowed()) { response.writeHead(403).end(); return; }
            if (createHash('sha256').update(photo).digest('hex') !== digest) throw new Error('Digest mismatch');
            if (isAudio) { validateRecording(photo); await options.receiveAudio!(photo, id); }
            else {
                await options.receive(photo, id, 'wifi');
                console.log(`Wi-Fi 照片请求体接收 ${elapsed} ms（不含联网与握手）`);
            }
            if (!allowed()) { response.writeHead(403).end(); return; }
            response.writeHead(204).end(); // ACK only after atomic save; image processing is queued separately.
        })().catch(() => { if (!response.headersSent) response.writeHead(400); response.end(); });
    });
    server.maxConnections = 4;
    server.requestTimeout = 12000;
    server.headersTimeout = 4000;
    server.setTimeout(5000, socket => socket.destroy());
    server.on('tlsClientError', () => {}); // Unauthenticated campus peers are rejected without credential logs.
    return server;
}

const messages: Record<string, string> = {
    disabled: '仅使用蓝牙传图', configured: '配置已收到，等待互通测试', joining: '板子正在连接 Wi-Fi',
    connecting: '正在连接当前蓝牙终端', probing: '正在验证与当前蓝牙终端的 Wi-Fi 互通', ready: '可通过 Wi-Fi 传给当前蓝牙终端；板子 Wi-Fi 已待机关闭',
    sending: '正在通过 Wi-Fi 传图', sent: '照片已通过 Wi-Fi 保存，板子 Wi-Fi 已关闭',
    audio_sending: '正在通过 Wi-Fi 将录音保存到当前终端',
    audio_sent: '录音已保存到当前终端本地，板子 Wi-Fi 已关闭',
    join_failed: '板子未连上 Wi-Fi；照片仍可走蓝牙，录音暂存在板内。请检查 2.4GHz 覆盖或网络密码',
    unreachable: '已连上 Wi-Fi，未完成与本机的加密传输确认，照片暂用蓝牙',
    interface_unavailable: '无法绑定 Mac Wi-Fi 网卡，照片暂用蓝牙',
    waiting_for_address: '正在等待 Wi-Fi 网卡取得局域网地址，照片暂用蓝牙',
    cancelled: '操作已取消，板子 Wi-Fi 已关闭', provisioning: '正在通过加密蓝牙发送配置',
    pairing_failed: '蓝牙配网未完成；如 macOS 弹出配对提示，请确认后重试',
    unsupported: '板上固件尚不支持 Wi-Fi 配网', offline: '等待板子蓝牙连接',
    firmware_update_required: '网络已保存，需要更新眼镜固件才能使用自动读取的网络密钥；照片仍可走蓝牙',
    radio_error: 'Wi-Fi 关闭失败，已停用后续 Wi-Fi 发送；若板子发热请断电',
    scanning: '正在扫描目标网络的 2.4GHz 信号',
    no_2g_ap: '本次未扫描到同名的 2.4GHz 网络；请核对 Wi-Fi 名称和覆盖，当前仍可用蓝牙传图',
};

export async function startWifiTransport(options: {
    output: string; receive: (photo: Buffer, id: string, transport: string) => Promise<void>;
    receiveAudio: (audio: Buffer, id: string) => Promise<SavedAudio>;
    connected: () => boolean; setupPort?: number; wifiPort?: number;
    readCurrentWifi?: () => Promise<MacWifiCredentials>;
    followDevice?: string;
    returnLookup?: ReturnLookup;
    bindWifi?: (server: import('node:net').Server) => string | null;
}) {
    const settingsPath = join(options.output, '.wifi-settings.json');
    const sessionPath = join(options.output, '.wifi-session.json');
    let settings = { ...defaults };
    try { settings = validateSettings(JSON.parse(await readFile(settingsPath, 'utf8'))); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error('Wi-Fi 配置不可读，保持蓝牙模式'); }
    const binding = createWifiReceiverBinding(options.connected);
    const auto = options.followDevice !== undefined;
    let saved = settings;
    if (auto) settings = { enabled: false, ssid: '', password: '' };
    let status = 'offline', board: Record<string, unknown> = {}, lastProbeAt = 0, lastPhotoAt = 0;
    let lastAudio: SavedAudio | undefined;
    let importing = false;
    let revision = randomUUID(), published = '', publishing = Promise.resolve();
    let wifiPort = options.wifiPort ?? WIFI_PORT, setupPort = options.setupPort ?? SETUP_PORT;
    let wifiInterface: string | null | undefined = options.bindWifi ? null : undefined;
    const needsCredentialUpdate = () => isRawWifiPsk(settings.password) && board.psk64 !== true;
    const publish = () => {
        publishing = publishing.then(async () => {
            const hosts = localAddresses(wifiInterface);
            const session = binding.current(), peer = binding.peer();
            const available = settings.enabled && hosts.length > 0 && !!session && !needsCredentialUpdate();
            const payload = available ? encodeWifiConfig(settings, hosts, wifiPort, session!.key).toString('hex') : '0100';
            const value = { revision, payload, peer: peer ?? null };
            const content = JSON.stringify(value);
            if (content !== published) { await atomicPrivateJson(sessionPath, value); published = content; }
        }).catch(() => console.error('Wi-Fi 配网会话无法更新，仍可使用蓝牙'));
        return publishing;
    };
    const receiver = createWifiPhotoServer({ session: () => wifiInterface !== null && settings.enabled && !needsCredentialUpdate() ? binding.current() : undefined,
        receive: async (...args) => { await options.receive(...args); lastPhotoAt = Date.now(); },
        receiveAudio: async (audio, id) => { lastAudio = await options.receiveAudio(audio, id); },
        onProbe: () => { lastProbeAt = Date.now(); },
    });
    await new Promise<void>((resolve, reject) => { receiver.once('error', reject); receiver.listen(wifiPort, '0.0.0.0', resolve); });
    wifiPort = (receiver.address() as import('node:net').AddressInfo).port;
    if (options.bindWifi) {
        wifiInterface = options.bindWifi(receiver);
        if (wifiInterface) console.log(`眼镜 Wi-Fi 接收端口 ${wifiPort} 已绑定 ${wifiInterface}`);
        else {
            receiver.close();
            console.error(messages.interface_unavailable);
        }
    }
    let monitor: ReturnType<typeof startMonitor> | undefined;
    let persisting = Promise.resolve();
    const follower = createFollower(saved, options.readCurrentWifi ?? readMacWifi, profile => {
        settings = profile ? { enabled: true, ...profile } : { enabled: false, ssid: '', password: '' };
        receiver.closeAllConnections();
        revision = randomUUID(); lastProbeAt = 0; status = profile ? 'provisioning' : 'disabled';
        if (profile?.password && (profile.ssid !== saved.ssid || profile.password !== saved.password)) {
            const next = settings;
            saved = next;
            persisting = persisting.then(() => atomicPrivateJson(settingsPath, next))
                .catch(() => console.error('当前网络仅在本次运行期间可用'));
        }
        void publish();
    });
    let signal = 'waiting';
    const json = (response: ServerResponse, code: number, value: unknown) => {
        response.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        response.end(JSON.stringify(value));
    };
    const setup = createServer((request, response) => {
        void (async () => {
            if (request.headers.host !== `127.0.0.1:${setupPort}`) { response.writeHead(403).end(); return; }
            response.setHeader('X-Frame-Options', 'DENY');
            response.setHeader('X-Content-Type-Options', 'nosniff');
            response.setHeader('Cache-Control', 'no-store');
            if (auto && request.method === 'POST' && request.url === '/network') {
                if (request.headers.origin || request.headers['content-type'] !== 'application/json' ||
                    !monitor?.accept(request.headers.authorization)) { response.writeHead(403).end(); return; }
                const data = JSON.parse((await body(request, 512)).toString('utf8'));
                const peer = binding.peer(), network = networkFrom(data);
                signal = network ? 'associated' : ['permission','unsupported'].includes(data.state) ? data.state : 'unavailable';
                follower.observe(network, peer?.device === options.followDevice ? peer?.session : undefined);
                response.writeHead(204).end(); return;
            }
            if (!auto && request.method === 'GET' && request.url === '/') {
                response.setHeader('Content-Type', 'text/html; charset=utf-8');
                response.end(await readFile(new URL('../../scripts/wifi_setup.html', import.meta.url))); return;
            }
            if (request.method === 'GET' && request.url === '/status') {
                const addresses = localAddresses(wifiInterface);
                const state = wifiInterface === null ? 'interface_unavailable' :
                    !settings.enabled ? 'disabled' : !binding.current() ? 'offline' :
                    !addresses.length ? 'waiting_for_address' :
                    needsCredentialUpdate() ? 'firmware_update_required' : status;
                json(response, 200, { enabled: settings.enabled, ssid: settings.ssid, hasPassword: !!settings.password,
                    credentialType: isRawWifiPsk(settings.password) ? 'psk' : settings.password ? 'passphrase' : 'open',
                    follow: auto ? { signal, state: follower.state() } : undefined,
                    status: state, message: messages[state] ?? '等待板子状态', board, addresses, wifiInterface,
                    connected: options.connected(), receiver: binding.peer()?.device ?? null,
                    receiverName: '当前蓝牙连接的这台电脑', lastProbeAt, lastPhotoAt, lastAudio }); return;
            }
            if (!auto && request.method === 'POST' && ['/configure', '/retry', '/import-current'].includes(request.url ?? '')) {
                if (request.headers.origin !== `http://127.0.0.1:${setupPort}` ||
                    request.headers['content-type'] !== 'application/json') { response.writeHead(403).end(); return; }
                const input = JSON.parse((await body(request, 1024)).toString('utf8'));
                if (request.url === '/import-current') {
                    if (importing) { json(response, 409, { error: '正在等待系统授权，请完成当前读取。' }); return; }
                    importing = true;
                    const startedRevision = revision;
                    try {
                        const current = await (options.readCurrentWifi ?? readMacWifi)();
                        if (revision !== startedRevision || response.destroyed) {
                            json(response, 409, { error: '读取期间配置或蓝牙连接发生变化，请重新使用当前网络。' }); return;
                        }
                        const next = validateSettings({ enabled: true, ssid: current.ssid, password: current.password });
                        await atomicPrivateJson(settingsPath, next);
                        settings = next; receiver.closeAllConnections();
                        revision = randomUUID(); status = 'provisioning'; lastProbeAt = 0;
                        await publish();
                        // Never return the credential to the browser.
                        json(response, 200, { ok: true, ssid: current.ssid,
                            message: `已保存 ${current.ssid}，眼镜蓝牙连接后会自动同步。` +
                                (needsCredentialUpdate() ? ' 当前网络使用系统保存的原始密钥，需要支持该格式的眼镜固件。' : '') +
                                (current.band > 1 ? ' Mac 当前使用高频段，眼镜仍需要同名的 2.4GHz 信号。' : '') +
                                (current.security === 'open' ? ' 开放网络无需 Wi-Fi 密码；网页认证和设备互通仍需单独验证。' : '') });
                    } catch (error) {
                        json(response, 400, { error: error instanceof MacWifiError ? error.message : '当前网络读取或保存失败，未完成配网。' });
                    } finally { importing = false; }
                    return;
                }
                if (request.url === '/configure') {
                    const next = validateSettings({ ...input, password: input.keepPassword === true ? settings.password : input.password });
                    await atomicPrivateJson(settingsPath, next);
                    settings = next;
                    receiver.closeAllConnections();
                }
                revision = randomUUID(); status = settings.enabled ? 'provisioning' : 'disabled';
                lastProbeAt = 0;
                await publish();
                json(response, 200, { ok: true }); return;
            }
            response.writeHead(404).end();
        })().catch(() => json(response, 400, { error: '配置无效或服务暂时不可用；请检查网络名称和密码长度' }));
    });
    try {
        await new Promise<void>((resolve, reject) => { setup.once('error', reject); setup.listen(setupPort, '127.0.0.1', resolve); });
        setupPort = (setup.address() as import('node:net').AddressInfo).port;
        await publish();
    } catch (error) { receiver.closeAllConnections(); receiver.close(); setup.close(); throw error; }
    const timer = setInterval(() => void publish(), 2000);
    if (auto) monitor = startMonitor(setupPort, () => { signal = 'waiting'; follower.observe(); });
    console.log(auto ? '已启用 Mac Wi-Fi 后台跟随' : '已启动本机配网服务');
    return {
        sessionPath,
        setupPort: (setup.address() as import('node:net').AddressInfo).port,
        setPeer(peer?: BlePeer) {
            if (binding.set(peer)) {
                if (auto) follower.observe();
                // Invalidate established requests as well as future TLS handshakes.
                receiver.closeAllConnections();
                revision = randomUUID(); board = {}; lastProbeAt = 0;
                status = peer ? 'provisioning' : 'offline';
            }
            return publish();
        },
        update(value: Record<string, unknown>) {
            if (!binding.peer() || value.peerSession !== binding.peer()?.session) return;
            const newFailure = status !== 'unreachable' || board.ip !== value.ip;
            if (typeof value.state === 'string') status = value.state;
            board = { state: value.state, firmware: value.firmware, ip: value.ip, aps: value.aps, targetAps: value.targetAps,
                audioState: value.audioState, audioBytes: value.audioBytes, voiceStream: value.voiceStream === true,
                // Bridge progress events omit capabilities; retain them only within this BLE session.
                psk64: typeof value.psk64 === 'boolean' ? value.psk64 : board.psk64 === true };
            console.log(`Wi-Fi：${messages[status] ?? '状态更新'}`);
            void publish();
            if (newFailure && status === 'unreachable' && settings.enabled && wifiInterface &&
                options.returnLookup && typeof board.ip === 'string') {
                const failedRevision = revision, ip = board.ip;
                const current = () => revision === failedRevision && status === 'unreachable' &&
                    board.ip === ip && settings.enabled && binding.peer()?.session === value.peerSession;
                watchWifiReturn(ip, wifiInterface, options.returnLookup, current, () => {
                    if (needsCredentialUpdate() || !localAddresses(wifiInterface).length) return;
                    revision = randomUUID();
                    status = 'provisioning';
                    lastProbeAt = 0;
                    console.log('眼镜的回程已恢复到 Wi-Fi，重新验证当前蓝牙会话');
                    void publish();
                });
            }
        },
        async close() {
            monitor?.close(); clearInterval(timer); binding.set(); if (auto) follower.observe();
            await publishing; await persisting;
            await atomicPrivateJson(sessionPath, { revision: randomUUID(), payload: '0100', peer: null });
            receiver.closeAllConnections(); setup.closeAllConnections(); receiver.close(); setup.close();
        },
    };
}
