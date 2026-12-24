import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { setTimeout as pause } from 'node:timers/promises';

// Node supervises a separate Python event loop: its own timer is not proof that
// CoreBluetooth/Python survived system sleep. Restart the whole BLE process so
// macOS also releases its old central session and notification subscription.
export function superviseBleProcess(options: {
    command: string;
    args: string[];
    signal: AbortSignal;
    onReset: (reason: string) => void;
    heartbeatTimeoutMs?: number;
    pollMs?: number;
    restartDelayMs?: number;
    wallNow?: () => number;
}) {
    return (async function* () {
        const wallNow = options.wallNow ?? Date.now;
        let args = [...options.args];
        while (!options.signal.aborted) {
            const child = spawn(options.command, args, { stdio: ['ignore', 'pipe', 'inherit'] });
            let error: Error | undefined;
            const done = new Promise<void>(resolve => {
                child.once('error', caught => { error = caught; resolve(); });
                child.once('close', () => resolve());
            });
            const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
            const timeout = options.heartbeatTimeoutMs ?? 6000;
            let lastActivity = wallNow(), lastTick = lastActivity;
            let clockOffset = wallNow() - performance.now();
            let restarting = false;
            let subscribed = false;
            let forceKill: NodeJS.Timeout | undefined;
            const kill = () => {
                child.kill('SIGTERM');
                forceKill ??= setTimeout(() => child.kill('SIGKILL'), 1000);
                forceKill.unref();
            };
            const aborted = () => { lines.close(); kill(); };
            options.signal.addEventListener('abort', aborted, { once: true });
            const restart = (reason: string) => {
                if (restarting || options.signal.aborted) return;
                restarting = true;
                options.onReset(reason);
                kill();
            };
            const timer = setInterval(() => {
                const now = wallNow();
                // A long timer gap includes Mac sleep even when its BLE stack
                // silently retains the link and omits disconnected_callback.
                const nextOffset = now - performance.now();
                const resumed = now - lastTick > timeout || nextOffset - clockOffset > 500;
                clockOffset = nextOffset;
                lastTick = now;
                if (!restarting && !options.signal.aborted &&
                    (resumed || now - lastActivity > timeout)) {
                    restart(resumed ? '检测到电脑休眠/长时间暂停，正在重建蓝牙接收会话'
                        : '蓝牙桥接心跳过期，正在重启接收会话');
                }
            }, options.pollMs ?? 1000);
            try {
                for await (const line of lines) {
                    // Activity is from Python, never synthesized by Node.
                    lastActivity = wallNow();
                    if (line.includes('"heartbeat"') || line.includes('"connection"') || line.includes('"reset"')) {
                        const event = JSON.parse(line) as { type: string; connected?: boolean; device?: string };
                        if (event.type === 'connection') {
                            subscribed = event.connected === true;
                            if (subscribed && typeof event.device === 'string' && !args.includes('--device')) {
                                args = [...args, '--device', event.device];
                            }
                        }
                        if (event.type === 'reset') subscribed = false;
                        if (event.type === 'heartbeat' && event.connected === false && subscribed) {
                            restart('蓝牙会话已失效但没有断线回调，正在重新订阅');
                        }
                    }
                    if (!restarting && !options.signal.aborted) yield line;
                }
            } finally {
                clearInterval(timer);
                options.signal.removeEventListener('abort', aborted);
                lines.close();
                kill();
                await done;
                clearTimeout(forceKill);
            }
            if (error) throw error;
            if (!restarting) {
                if (!options.signal.aborted) throw new Error('蓝牙桥接进程意外退出');
                break;
            }
            if (!options.signal.aborted) {
                try { await pause(options.restartDelayMs ?? 1000, undefined, { signal: options.signal }); }
                catch { break; }
            }
        }
    })();
}
