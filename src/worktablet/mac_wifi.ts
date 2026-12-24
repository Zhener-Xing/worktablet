import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { isWifiCredential } from './wifi_credentials.ts';

const errors: Record<string, string> = {
    unavailable: '当前系统无法自动读取 Wi-Fi，请使用手动配置。',
    helper_missing: '尚未安装本机 Wi-Fi 读取组件，请先运行 python3 scripts/build_wifi_import.py。',
    location_disabled: '请在系统设置的“隐私与安全性 → 定位服务”中开启定位服务，以便读取 Wi-Fi 名称。',
    location_denied: '请在系统设置的定位服务中允许 worktablet Wi-Fi 配网读取当前网络名称，然后重试。',
    network_unavailable: '未能读取当前 Wi-Fi，请确认 Mac 已连接网络，并已允许 worktablet Wi-Fi 配网使用定位服务。',
    unsupported_security: '当前网络的认证方式不支持自动配网；不会读取校园账号或企业认证凭据。',
    password_missing: '钥匙串未找到当前网络的普通 Wi-Fi 密码，请手动配置一次。',
    keychain_denied: '未能获得当前 Wi-Fi 密码；可重新尝试并同意系统钥匙串提示，或手动配置。',
    network_changed: '读取期间 Mac 更换了 Wi-Fi，请重新使用当前网络。',
    timeout: '读取 Wi-Fi 超时；请处理系统授权提示后重试，原网络配置未更改。',
    invalid_result: '无法使用读取到的网络配置，原网络配置未更改。',
    invalid_network_name: '当前 Wi-Fi 名称无法按板端格式保存，原网络配置未更改。',
    invalid_password_format: '钥匙串返回的密码格式与板端配网格式不兼容，原网络配置未更改。',
    invalid_network_type: '未能识别当前网络的频段或认证信息，原网络配置未更改。',
    raw_psk_wpa3: '该网络要求 WPA3 密码验证，钥匙串只提供原始密钥，无法自动配网；可手动填写原密码。',
    launch_failed: 'Wi-Fi 读取组件未能完成，请重试或使用手动配置。',
};
export class MacWifiError extends Error {
    constructor(code: string) { super(errors[code] ?? errors.invalid_result); }
}
export type MacWifiCredentials = { ssid: string; password: string; security: 'open' | 'personal'; band: number };
export function parseMacWifiResult(value: unknown): MacWifiCredentials {
    if (!value || typeof value !== 'object') throw new MacWifiError('invalid_result');
    const v = value as Record<string, unknown>;
    if ('error' in v) throw new MacWifiError(typeof v.error === 'string' ? v.error : 'invalid_result');
    if (typeof v.ssid !== 'string' || Buffer.byteLength(v.ssid) < 1 || Buffer.byteLength(v.ssid) > 32 ||
        /[\x00-\x1f\x7f]/.test(v.ssid)) throw new MacWifiError('invalid_network_name');
    if (![0, 1, 2, 3].includes(v.band as number) || !['open', 'personal'].includes(v.security as string))
        throw new MacWifiError('invalid_network_type');
    if (typeof v.password !== 'string' ||
        !(v.security === 'open' && v.password === '' || v.security === 'personal' && v.password !== '' && isWifiCredential(v.password)))
        throw new MacWifiError('invalid_password_format');
    return { ssid: v.ssid, password: v.password, security: v.security as 'open' | 'personal', band: v.band as number };
}

type Launch = (port: number, token: string) => Promise<void>;
export async function readMacWifi(options: { launch?: Launch; timeoutMs?: number } = {}): Promise<MacWifiCredentials> {
    const app = fileURLToPath(new URL('../../dist/worktablet WiFi Import.app', import.meta.url));
    if (!options.launch) {
        if (process.platform !== 'darwin') throw new MacWifiError('unavailable');
        try { await access(`${app}/Contents/MacOS/worktabletWiFiImport`); }
        catch { throw new MacWifiError('helper_missing'); }
    }
    const launch: Launch = options.launch ?? ((port, token) => new Promise((resolve, reject) => {
        // Credentials never appear in arguments, process output or shell text.
        execFile('/usr/bin/open', ['-g', '-n', '-W', app, '--args', '--port', String(port), '--token', token],
            { timeout: 160000, maxBuffer: 4096 }, error => error ? reject(new MacWifiError('launch_failed')) : resolve());
    }));
    const token = randomBytes(32).toString('hex');
    return new Promise((resolve, reject) => {
        let done = false, claimed = false;
        let port = 0;
        const finish = (error?: Error, result?: MacWifiCredentials) => {
            if (done) return;
            done = true; clearTimeout(timer); server.close(); server.closeAllConnections();
            if (error) reject(error); else resolve(result!);
        };
        const server = createServer((request, response) => {
            void (async () => {
                const auth = Buffer.from(request.headers.authorization ?? '');
                const expected = Buffer.from(`Bearer ${token}`);
                if (request.method !== 'POST' || request.url !== '/result' || request.headers.origin ||
                    request.headers.host !== `127.0.0.1:${port}` || request.headers['content-type'] !== 'application/json' ||
                    auth.length !== expected.length || !timingSafeEqual(auth, expected)) {
                    response.writeHead(403).end(); return;
                }
                if (claimed || done) { response.writeHead(409).end(); return; }
                claimed = true;
                const chunks: Buffer[] = []; let size = 0;
                for await (const chunk of request) {
                    size += chunk.length;
                    if (size > 2048) throw new MacWifiError('invalid_result');
                    chunks.push(Buffer.from(chunk));
                }
                const result = parseMacWifiResult(JSON.parse(Buffer.concat(chunks).toString('utf8')));
                response.writeHead(204).end();
                response.once('finish', () => finish(undefined, result));
            })().catch(error => {
                response.writeHead(400).end();
                finish(error instanceof MacWifiError ? error : new MacWifiError('invalid_result'));
            });
        });
        server.requestTimeout = 10000; server.headersTimeout = 5000; server.maxConnections = 4;
        const timer = setTimeout(() => finish(new MacWifiError('timeout')), options.timeoutMs ?? 155000);
        server.on('error', () => finish(new MacWifiError('unavailable')));
        server.listen(0, '127.0.0.1', () => {
            port = (server.address() as AddressInfo).port;
            void launch(port, token).then(() => {
                if (!done) finish(new MacWifiError('launch_failed'));
            }).catch(() => finish(new MacWifiError('launch_failed')));
        });
    });
}
