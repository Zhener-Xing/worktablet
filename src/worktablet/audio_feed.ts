import { mkdir, lstat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { atomicPrivateJson } from './wifi_transport.ts';
import { VoiceStream } from './voice_stream.ts';
import { createAudioStore, validateRecording, type SavedAudio } from './audio_recording.ts';

type Stage = 'recording' | 'transferring' | 'pending' | 'interrupted' | 'failed' | 'saved';
type Event = { id: string; started: number; updated: number; state: Stage; ms: number; levels: number[]; sourceSHA256?: string; liveBytes?: number; streamed?: boolean };

function waveform(wav: Buffer) {
    const levels: number[] = [];
    for (let i = 44; i < wav.length; i += 2560) {
        const end = Math.min(i+2560, wav.length), n = (end-i)/2;
        let sum = 0, squares = 0;
        for (let p = i; p < end; p += 2) {
            const x = wav.readInt16LE(p);
            sum += x; squares += x*x;
        }
        const power = Math.max(1, squares/n - (sum/n)**2);
        levels.push(Math.max(0, Math.min(255, Math.round((10*Math.log10(power)-24.08)*255/54))));
    }
    return levels;
}

// The native workbench tails bounded private PCM prefixes while recording.
export function createAudioFeed(output: string, wake: () => void, store = createAudioStore(output)) {
    const launched = Date.now();
    const directory = join(output, '.workbench-audio');
    let stream: VoiceStream | undefined;
    function discard() {
        const old = stream;
        stream = undefined;
        if (old) void old.close().catch(() => console.error('临时语音清理失败'));
    }
    let active: Event | undefined;
    const recent = new Map<string, Event>();
    let lastStream: {id: string; receipt: SavedAudio} | undefined;
    let pending = Promise.resolve();
    function write(event: Event) {
        event.updated = Date.now();
        const snapshot = { ...event, levels: [...event.levels] };
        const first = !recent.has(event.id);
        recent.set(event.id,event);
        if (recent.size > 32) recent.delete(recent.keys().next().value!);
        pending = pending.then(async () => {
            await mkdir(directory, { recursive: true, mode: 0o700 });
            if (!(await lstat(directory)).isDirectory()) throw Error();
            await atomicPrivateJson(join(directory,event.id + '.json'), snapshot);
            if (first) wake();
        }).catch(() => console.error('录音状态暂时无法显示'));
        return pending;
    }
    function interrupt() {
        discard();
        if (!active) return;
        const event = active; active = undefined;
        event.state = 'interrupted'; void write(event);
    }
    function meter(packet: Buffer) {
        if (packet.length < 2 || packet.readUInt16LE(0) !== 0xfffd) return false;
        if (packet.length !== 20 || packet[2] > 253) return true;
        const tick = packet[2], value = packet[3], id = packet.subarray(4).toString('hex');
        let event = recent.get(id);
        if (event?.state === 'saved' || (event && event.state !== 'recording' && tick !== 253)) return true;
        if (!event) {
            if (tick <= 250) interrupt();
            event = { id, started: Date.now() - Math.min(250,tick <= 250 ? tick : value)*80,
                updated: Date.now(), state: 'recording', ms: 0, levels: [] };
        }
        if (tick <= 250) {
            if (tick && tick <= event.levels.length) return true;
            active = event;
            if (tick) {
                while (event.levels.length < tick-1) event.levels.push(0);
                event.levels.push(value); event.ms = tick * 80;
            }
        } else {
            if (event === active) active = undefined;
            if (stream?.id === id) discard();
            delete event.liveBytes;
            event.ms = Math.max(event.ms, Math.min(value,250)*80);
            event.state = tick === 251 ? 'transferring' : tick === 253 ? 'pending' : 'failed';
        }
        void write(event);
        return true;
    }
    return {
        // A lost BLE ACK can cause the board to retry its uncompressed original.
        // It has the same ID but a different digest. Keep the already committed text.
        async wifi(wav: Buffer, id: string) {
            if (lastStream?.id === id && recent.get(id)?.streamed) {
                if (lastStream.receipt.durationMs !== validateRecording(wav)) throw Error('补传时长不一致');
                return lastStream.receipt;
            }
            const saved = await store(wav,id);
            await this.saved(id,wav,saved.savedAt);
            return saved;
        },
        async voice(packet: Buffer) {
            if (packet.length < 2 || ![0xfffc,0xfffb].includes(packet.readUInt16LE(0))) return false;
            const id = packet.toString('hex',2,18);
            try {
                if (packet.length === 150 && packet.readUInt32LE(18) === 0 && !stream && !recent.get(id)?.streamed) {
                    if (active?.id !== id) meter(Buffer.concat([Buffer.from([253,255,0,0]),packet.subarray(2,18)]));
                    if (active?.id === id) stream = new VoiceStream(directory,id);
                }
                const current = stream;
                if (!current || current.id !== id || active?.id !== id) return true;
                if (packet[0] === 0xfc) {
                    current.append(packet);
                    if (current.bytes % 2560 === 0) {
                        await current.publish();
                        if (active?.id === id && current === stream) {
                            active.liveBytes = current.bytes;
                            // Keep publishing even if individual display meter packets are dropped.
                            if (Date.now()-active.updated > 130) void write(active);
                        }
                    }
                } else {
                    const wav = current.finish(packet);
                    const saved = await store(wav,id);
                    await this.saved(id,wav,saved.savedAt,true);
                    lastStream = {id,receipt:saved};
                    discard();
                }
            } catch {
                discard(); // No ACK. The board can deliver its original WAV over Wi-Fi.
                if (active?.id === id) { delete active.liveBytes; void write(active); }
            }
            return true;
        },
        meter, interrupt, drain: () => pending,
        expire(now = Date.now()) {
            if (active && now-active.updated > 3000) interrupt();
            for (const event of recent.values()) if (event.state === 'transferring' && now-event.updated > 26000) {
                event.state = 'pending'; void write(event);
            }
        },
        saved(id: string, wav: Buffer, savedAt: number, streamed = false) {
            if (!/^[a-f0-9]{32}$/.test(id)) throw Error('录音编号无效');
            const ms = validateRecording(wav);
            if (active?.id === id) active = undefined;
            // Only new captures can be removed by the desktop after a verified transcript.
            const sourceSHA256 = savedAt >= launched ? createHash('sha256').update(wav).digest('hex') : undefined;
            return write({id, sourceSHA256, streamed, started: recent.get(id)?.started ?? Date.now()-ms, updated: Date.now(),
                ms, levels:waveform(wav), state:'saved'});
        },
    };
}
