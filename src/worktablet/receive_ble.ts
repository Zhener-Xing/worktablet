import { execFile, spawn } from 'node:child_process';
import { access, mkdir, readFile } from 'node:fs/promises';
import { writeFileSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { saveJpeg } from './capture_image.ts';
import { createLivePhotoReceiver } from './live_photo_receiver.ts';
import { previousCaptures, removePreviousCaptures } from './latest_capture.ts';
import { superviseBleProcess } from './ble_process.ts';
import { createPhotoDelivery, startWifiTransport } from './wifi_transport.ts';
import { bindMacWifiSocket, macReturnInterface } from './mac_wifi_socket.ts';
import { createAudioStore } from './audio_recording.ts';
import { createAudioFeed } from './audio_feed.ts';
import { publishWorkbenchPhoto } from './workbench_photo_feed.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const { values } = parseArgs({ allowNegative: true, options: {
    output: { type: 'string' },
    device: { type: 'string' },
    stdin: { type: 'boolean', default: false }, // 用录制/模拟小包验收，不启动蓝牙。
    scan: { type: 'boolean', default: true },
    'no-panel': { type: 'boolean' }, // Accepted for older launch agents until their next install.
    aspect: { type: 'string', default: 'auto' },
    help: { type: 'boolean', short: 'h' },
} });

if (values.help) {
    console.log('npm run receive -- [--output 目录] [--device 设备UUID] [--aspect auto|4:3|16:9] [--no-scan]\n默认保存到 received/，每收到一张照片立即在后台裁切、拉正并生成白底彩色版，结果位于保存目录的 scanned/。新图处理成功后删除此前接收的原图及处理目录，只保留最新结果；失败则保留上一张。\n--no-scan：只保存原图，关闭自动处理和清理。Ctrl+C 退出。\n--stdin：从标准输入读取桥接 JSON，用于离线验证。');
} else {
    const bundled = root.endsWith('/Contents/Resources/receiver');
    const inbox = bundled ? join(homedir(),'Library/Application Support/worktablet/received') : join(root,'received');
    const output = resolve(values.output ?? inbox);
    const workbenchApp = bundled ? resolve(root,'../../..') : join(root,'worktablet.app');
    let openingWorkbench = false;
    function openWorkbenchIfNeeded() {
        if (values.stdin || process.platform !== 'darwin' || output !== inbox || openingWorkbench) return;
        openingWorkbench = true;
        // Keep the existing editor's focus and selection intact if it is already running.
        execFile('/usr/bin/pgrep', ['-x', 'worktablet'], error => {
            if (!error || Number(error.code) !== 1) { openingWorkbench = false; return; }
            execFile('/usr/bin/open', ['-g', workbenchApp], launchError => {
                openingWorkbench = false;
                if (launchError) console.error('worktablet 暂时无法启动，接收内容会在下次打开时显示。');
            });
        });
    }
    await mkdir(output, { recursive: true, mode: 0o700 });
    let connected = false, connectedAt = 0, bridgeSeenAt = 0;
    const publishConnection = () => {
        if (values.stdin) return;
        const path = join(output, '.ble-state.json');
        const temporary = `${path}.${process.pid}.tmp`;
        writeFileSync(temporary, JSON.stringify({ connected: connected && Date.now() - bridgeSeenAt < 4000,
            connectedAt, updated: Date.now() / 1000 }), { mode: 0o600 });
        renameSync(temporary, path);
    };
    publishConnection();
    const heartbeat = values.stdin ? undefined : setInterval(publishConnection, 2000);
    const receiver = createLivePhotoReceiver({
        onDrop: reason => console.error(`[丢弃] ${reason}`),
        onComplete: (ms, packets) => console.log(`蓝牙照片从首包到结束包 ${ms} ms，共 ${packets} 个数据包`),
    });
    const python = bundled ? join(root, 'python/bin/python') : process.env.WORKTABLET_PYTHON ?? join(root, '.venv/bin/python');
    if (bundled) {
        process.env.PYTHONDONTWRITEBYTECODE = '1';
        process.env.PYTHONNOUSERSITE = '1';
    }
    let scans = Promise.resolve();
    const enqueueScan = (path: string, previous: string[]) => {
        // Serialize CPU work without blocking BLE notifications or packet timeout.
        scans = scans.then(() => new Promise<void>(resolveScan => {
            console.log(`开始自动处理：${path}`);
            const scanner = spawn(python, [join(root, 'scripts/scan_ppt.py'), path,
                '--output', join(output, 'scanned'), '--aspect', values.aspect ?? 'auto'],
            { stdio: ['ignore', 'pipe', 'pipe'] });
            let result = '';
            let errors = '';
            scanner.stdout.on('data', chunk => { result += chunk; });
            scanner.stderr.on('data', chunk => { errors += chunk; });
            const timeout = setTimeout(() => scanner.kill('SIGKILL'), 60_000);
            scanner.once('error', error => {
                clearTimeout(timeout);
                console.error(`课件处理无法启动：${error.message}；原图已保存。`);
                resolveScan();
            });
            scanner.once('close', async code => {
                clearTimeout(timeout);
                if (code !== 0) {
                    console.error(`课件处理未完成：${errors.trim() || '未找到页面或处理超时'}；原图已保存。`);
                }
                if (result.trim()) {
                    try {
                        const page = JSON.parse(result) as { output: string; status: string; warnings: string[] };
                        if (page.status !== 'not_found' && code === 0) {
                            // Publish a complete new image before retiring older captures.
                            // The snapshot was taken at receipt, so photos queued after this
                            // one cannot be deleted even if they arrived during CV processing.
                            await access(join(page.output, 'enhanced.png'));
                            console.log(`白底彩色课件已生成：${join(page.output, 'enhanced.png')}\n${page.warnings.join('\n')}`);
                            try {
                                await removePreviousCaptures(output, previous);
                                console.log(`最新课件已就绪；清理此前 ${previous.length} 张原图及对应处理目录。`);
                            } catch (error) {
                                console.error(`新课件已生成，但旧文件清理未完成：${error}`);
                            }
                        } else {
                            console.log(`页面检测结果：${page.output}\n${page.warnings.join('\n')}`);
                        }
                    } catch {
                        console.error('课件处理返回格式错误或结果不完整；原图与上一张结果已保留。');
                    }
                }
                resolveScan();
            });
        }));
    };
    const deliver = createPhotoDelivery(async (photo, transport) => {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const path = join(output, `${stamp}-${randomUUID()}.jpg`);
        const temporary = `${path}.partial`;
        await saveJpeg(temporary, photo);
        renameSync(temporary, path);
        try {
            await publishWorkbenchPhoto(output, basename(path), photo);
            openWorkbenchIfNeeded();
        }
        catch { console.error('照片已保存，工作台照片提示暂时不可用；原图接收不受影响。'); }
        console.log(`已保存 ${photo.length} 字节（${transport === 'wifi' ? 'Wi-Fi' : '蓝牙'}）：${path}`);
        if (values.scan) {
            try { enqueueScan(path, await previousCaptures(output, basename(path))); }
            catch { console.error('原图已保存，但自动处理排队失败；不要求板子重复发送。'); }
        }
    });
    let wifi: Awaited<ReturnType<typeof startWifiTransport>> | undefined;
    const saveAudio = createAudioStore(output);
    const audioFeed = createAudioFeed(output, openWorkbenchIfNeeded, saveAudio);
    const boundDevice = values.device ?? (await readFile(join(output, '.worktablet-peer'), 'utf8')
        .catch(() => readFile(join(output, '.workglass-peer'), 'utf8').catch(() => ''))).trim();
    if (!values.stdin) {
        try { wifi = await startWifiTransport({ output, receive: deliver, followDevice: boundDevice,
            bindWifi: process.platform === 'darwin' ? server => bindMacWifiSocket(server, python) : undefined,
            returnLookup: process.platform === 'darwin' ? macReturnInterface : undefined,
            receiveAudio: async (audio, id) => {
                const saved = await audioFeed.wifi(audio, id);
                console.log(`录音已通过 Wi-Fi 保存到本地：${join(output, 'audio', saved.name)}（${saved.durationMs / 1000}秒，${saved.bytes}字节）`);
                return saved; // The native client handles on-device transcription.
            },
            connected: () => connected && Date.now() - bridgeSeenAt < 4000 }); }
        catch { console.error('Wi-Fi 接收服务启动失败；保留蓝牙传图。请检查 17864/17865 端口。'); }
    }
    const args = ['-u', join(root, 'scripts/ble_bridge.py')];
    if (wifi) args.push('--wifi-session', wifi.sessionPath);
    if (boundDevice) args.push('--device', boundDevice);
    const controller = new AbortController();
    const stdinLines = values.stdin ? createInterface({ input: process.stdin, crlfDelay: Infinity }) : undefined;
    const resetConnection = (reason: string) => {
        audioFeed.interrupt();
        connected = false; bridgeSeenAt = 0; publishConnection();
        void wifi?.setPeer();
        receiver.reset(reason);
        console.log(reason);
    };
    const lines = stdinLines ?? superviseBleProcess({ command: python, args,
        signal: controller.signal, onReset: resetConnection });
    const stop = () => {
        connected = false; publishConnection();
        void wifi?.setPeer();
        receiver.reset('停止接收');
        controller.abort();
        stdinLines?.close();
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    const timer = setInterval(() => { receiver.expire(); audioFeed.expire(); }, 500);
    console.log(`照片保存目录：${output}`);
    console.log(values.scan ? `自动课件处理已开启；只保留最新成功课件，结果目录：${join(output, 'scanned')}` : '仅保存原图，自动课件处理已关闭。');
    try {
        for await (const line of lines) {
            const event = JSON.parse(line) as { type?: string; data?: unknown; message?: string; connected?: boolean;
                state?: string; device?: string; session?: string };
            bridgeSeenAt = Date.now();
            if (event.type === 'packet') {
                if (typeof event.data !== 'string' || !/^(?:[0-9a-f]{2}){1,244}$/i.test(event.data)) {
                    receiver.reset('桥接数据格式错误');
                    continue;
                }
                const packet = Buffer.from(event.data, 'hex');
                if (audioFeed.meter(packet) || await audioFeed.voice(packet)) continue;
                const photo = receiver.receivePacket(packet);
                if (photo) {
                    await deliver(Buffer.from(photo), receiver.completedId(), 'ble');
                }
            } else if (event.type === 'wifi') {
                wifi?.update(event as Record<string, unknown>);
            } else if (event.type === 'heartbeat') {
                if (event.connected === false && connected) resetConnection('蓝牙连接已失效，等待重新订阅');
                publishConnection();
            } else if (event.type === 'connection') {
                connected = event.connected === true;
                connectedAt = connected ? Date.now() / 1000 : 0;
                await wifi?.setPeer(connected && event.device && event.session ?
                    { device: event.device, session: event.session } : undefined);
                publishConnection();
            } else if (event.type === 'reset') {
                resetConnection(event.message ?? '蓝牙断线');
            } else if (event.type === 'error') {
                console.error(event.message);
                process.exitCode = 1;
            } else if (event.type === 'status') {
                console.log(event.message);
            }
        }
    } catch (error) {
        console.error('接收或保存失败：', error);
        process.exitCode = 1;
    } finally {
        clearInterval(heartbeat);
        connected = false; publishConnection();
        clearInterval(timer);
        receiver.reset();
        controller.abort();
        stdinLines?.close();
        await wifi?.close();
        audioFeed.interrupt();
        await audioFeed.drain();
        await scans;
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
    }
}
