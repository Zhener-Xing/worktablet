import { createPhotoReceiver } from './capture_image.ts';

// 蓝牙入口的保护层；实际拼接继续调用你原来的 createPhotoReceiver。
export function createLivePhotoReceiver(options: {
    maxBytes?: number;
    idleTimeoutMs?: number;
    totalTimeoutMs?: number;
    onDrop?: (reason: string) => void;
    onComplete?: (elapsedMs: number, packets: number) => void;
} = {}) {
    const receiver = createPhotoReceiver();
    const maxBytes = options.maxBytes ?? 512 * 1024;
    const idleTimeout = options.idleTimeoutMs ?? 5000;
    const totalTimeout = options.totalTimeoutMs ?? 100000;
    let active = false;
    let bytes = 0;
    let expectedId = 0;
    let startedAt = 0;
    let lastPacketAt = 0;
    let pendingId: string | undefined, activeId: string | undefined, lastCompletedId: string | undefined;
    let pendingIdAt = 0;

    function reset(reason?: string) {
        const wasActive = active;
        receiver.reset();
        active = false;
        bytes = 0;
        expectedId = 0;
        pendingId = activeId = undefined;
        if (reason && wasActive) options.onDrop?.(reason);
    }

    function expire(now = Date.now()) {
        if (pendingId && now - pendingIdAt >= idleTimeout) pendingId = undefined;
        if (active && (now - lastPacketAt >= idleTimeout || now - startedAt >= totalTimeout)) {
            reset('接收超时，已丢弃半张照片');
        }
    }

    function receivePacket(packet: Uint8Array, now = Date.now()): Uint8Array | null {
        expire(now);
        if (packet.length < 2) { reset('包头不完整'); return null; }
        const id = packet[0] | (packet[1] << 8);
        if (id === 0xfffe) {
            reset('收到新照片标识，放弃未完成照片');
            if (packet.length === 18) { pendingId = Buffer.from(packet.subarray(2)).toString('hex'); pendingIdAt = now; }
            return null;
        }
        if (id === 0xffff && packet.length === 2) {
            if (!active) return null;
            const packets = expectedId;
            const photo = receiver.receivePacket(packet);
            lastCompletedId = activeId;
            reset();
            // 只做首尾标记检查，不能替代 JPEG 解码或 CRC 校验。
            if (!photo || photo.length < 4 || photo[0] !== 0xff || photo[1] !== 0xd8 ||
                photo[photo.length - 2] !== 0xff || photo[photo.length - 1] !== 0xd9) {
                options.onDrop?.('JPEG 首尾标记不完整，未保存');
                return null;
            }
            options.onComplete?.(Math.max(0, now - startedAt), packets);
            return photo;
        }
        if (packet.length === 2 || id === 0xffff) {
            reset('无效数据包');
            return null;
        }
        if (id === 0) {
            const nextId = pendingId;
            reset('收到新照片首包，放弃上一张未完成照片');
            activeId = nextId;
            active = true;
            startedAt = now;
        }
        if (!active) return null;
        if (id !== expectedId) { reset('照片缺包或编号不连续'); return null; }
        bytes += packet.length - 2;
        if (bytes > maxBytes) { reset('照片超过大小上限'); return null; }
        lastPacketAt = now;
        ++expectedId;
        receiver.receivePacket(packet);
        return null;
    }

    return { receivePacket, reset, expire, completedId: () => lastCompletedId };
}
