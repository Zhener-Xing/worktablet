import { execFile, spawnSync } from 'node:child_process';
import { isIPv4, type Server } from 'node:net';
import { fileURLToPath } from 'node:url';

// Read only the kernel's return interface for the IPv4 reported by the board.
// Numeric lookup: no DNS, network traffic, route edits or elevated privileges.
export function macReturnInterface(ip: string): Promise<string | undefined> {
    if (process.platform !== 'darwin' || !isIPv4(ip)) return Promise.resolve(undefined);
    return new Promise(resolve => {
        execFile('/sbin/route', ['-n', 'get', ip], { timeout: 1500, maxBuffer: 16384 },
            (error, out) => resolve(error ? undefined : /^\s*interface:\s*([a-z0-9]+)\s*$/m.exec(out)?.[1]));
    });
}

// Darwin inherits IP_BOUND_IF from a TCP listener when accepting connections.
// This needs to happen before the first handshake, not in the HTTP handler.
// Only duplicate the listener into the helper; the TLS session stays in Node.
export function bindMacWifiSocket(server: Server, python: string): string | null {
    if (process.platform !== 'darwin' || !server.listening) return null;
    // Node 24 does not expose a public setsockopt or server fd accessor.
    const fd = (server as Server & { _handle?: { fd?: number } })._handle?.fd;
    if (typeof fd !== 'number' || !Number.isInteger(fd) || fd < 3) return null;
    const helper = fileURLToPath(new URL('../../scripts/bind_wifi_socket.py', import.meta.url));
    try {
        const child = spawnSync(python, ['-I', '-S', '-B', helper], {
            stdio: ['ignore', 'pipe', 'ignore', fd], encoding: 'utf8', timeout: 4500,
        });
        const name = child.stdout?.trim();
        return child.status === 0 && name && /^en[0-9]+$/.test(name) ? name : null;
    } catch {
        return null;
    }
}
