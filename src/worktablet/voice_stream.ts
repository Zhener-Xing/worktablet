import { dirname, join } from 'node:path';
import { lstat, mkdir, open, unlink, type FileHandle } from 'node:fs/promises';
import { MAX_WAV_BYTES } from './audio_recording.ts';

const shifts = [-1,-1,-1,-1,2,4,6,8];
const steps = [
    7,8,9,10,11,12,13,14,16,17,19,21,23,25,28,31,34,37,41,45,50,55,60,66,73,80,88,97,107,
    118,130,143,157,173,190,209,230,253,279,307,337,371,408,449,494,544,598,658,724,796,
    876,963,1060,1166,1282,1411,1552,1707,1878,2066,2272,2499,2749,3024,3327,3660,4026,
    4428,4871,5358,5894,6484,7132,7845,8630,9493,10442,11487,12635,13899,15289,16818,
    18500,20350,22385,24623,27086,29794,32767
];

// One ordered, encrypted BLE utterance. Only its contiguous prefix can be previewed.
export class VoiceStream {
    readonly id: string;
    readonly path: string;
    private handle?: FileHandle;
    private wav = Buffer.alloc(MAX_WAV_BYTES);
    private index = 0;
    private sample = 0;
    private written = 0;
    bytes = 0;

    constructor(directory: string, id: string) {
        if (!/^[a-f0-9]{32}$/.test(id)) throw Error('无效语音编号');
        this.id = id;
        this.path = join(directory, id + '.pcm');
    }
    private decode(code: number) {
        const step = steps[this.index];
        const delta = (step >> 3) + (code & 4 ? step : 0) + (code & 2 ? step >> 1 : 0) + (code & 1 ? step >> 2 : 0);
        this.sample = Math.max(-32768, Math.min(32767, this.sample + (code & 8 ? -delta : delta)));
        this.index = Math.max(0, Math.min(88, this.index + shifts[code & 7]));
        this.wav.writeInt16LE(this.sample, 44 + this.bytes);
        this.bytes += 2;
    }
    append(packet: Buffer) {
        if (packet.length !== 150 || packet.readUInt16LE(0) !== 0xfffc ||
            packet.toString('hex',2,18) !== this.id || packet.readUInt32LE(18) !== this.bytes ||
            this.bytes + 512 > MAX_WAV_BYTES - 44) throw Error('语音帧不连续');
        for (const b of packet.subarray(22)) { this.decode(b & 15); this.decode(b >> 4); }
    }
    async publish() {
        if (!this.handle) {
            const directory = dirname(this.path);
            await mkdir(directory,{recursive:true,mode:0o700});
            if (!(await lstat(directory)).isDirectory()) throw Error('语音目录异常');
            this.handle = await open(this.path,'wx',0o600);
        }
        await this.handle.writeFile(this.wav.subarray(44+this.written,44+this.bytes));
        this.written = this.bytes;
    }
    finish(end: Buffer) {
        if (!this.bytes || end.length !== 22 || end.readUInt16LE(0) !== 0xfffb ||
            end.toString('hex',2,18) !== this.id || end.readUInt32LE(18) !== this.bytes) throw Error('语音末帧不匹配');
        const wav = this.wav.subarray(0,44+this.bytes);
        wav.write('RIFF'); wav.writeUInt32LE(wav.length-8,4); wav.write('WAVEfmt ',8);
        wav.writeUInt32LE(16,16); wav.writeUInt16LE(1,20); wav.writeUInt16LE(1,22);
        wav.writeUInt32LE(16000,24); wav.writeUInt32LE(32000,28);
        wav.writeUInt16LE(2,32); wav.writeUInt16LE(16,34);
        wav.write('data',36); wav.writeUInt32LE(this.bytes,40);
        return wav;
    }
    async close() {
        if (!this.handle) return;
        await this.handle.close();
        this.handle = undefined;
        await unlink(this.path).catch(() => {});
    }
}
