import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, link, unlink, readFile, lstat } from 'node:fs/promises';
import { join } from 'node:path';

export const MAX_WAV_BYTES = 640044;
export type SavedAudio = { name: string; bytes: number; durationMs: number; savedAt: number };

// Accept precisely the board's bounded PCM format, not arbitrary RIFF containers.
export function validateRecording(audio: Buffer): number {
    if (audio.length <= 44 || audio.length > MAX_WAV_BYTES || (audio.length-44) % 2 ||
        audio.toString('ascii', 0, 4) !== 'RIFF' || audio.readUInt32LE(4) !== audio.length-8 ||
        audio.toString('ascii', 8, 16) !== 'WAVEfmt ' || audio.readUInt32LE(16) !== 16 ||
        audio.readUInt16LE(20) !== 1 || audio.readUInt16LE(22) !== 1 ||
        audio.readUInt32LE(24) !== 16000 || audio.readUInt32LE(28) !== 32000 ||
        audio.readUInt16LE(32) !== 2 || audio.readUInt16LE(34) !== 16 ||
        audio.toString('ascii', 36, 40) !== 'data' || audio.readUInt32LE(40) !== audio.length-44) {
        throw new Error('录音必须是20秒以内的16kHz单声道16位PCM WAV');
    }
    return (audio.length-44) / 32;
}

export function createAudioStore(output: string) {
    const directory = join(output, 'audio');
    const pending = new Map<string, { digest: string; result: Promise<SavedAudio> }>();
    return async (audio: Buffer, id: string): Promise<SavedAudio> => {
        const durationMs = validateRecording(audio);
        if (!/^[0-9a-f]{32}$/.test(id)) throw new Error('录音编号无效');
        const digest = createHash('sha256').update(audio).digest('hex');
        const current = pending.get(id);
        if (current) {
            if (current.digest !== digest) throw new Error('同一录音编号的数据不一致');
            return current.result;
        }
        const result = (async () => {
            await mkdir(directory, { recursive: true, mode: 0o700 });
            const name = `wifi-${id}.wav`, destination = join(directory, name);
            const temporary = join(directory, `.${id}-${randomUUID()}.partial`);
            try {
                const file = await open(temporary, 'wx', 0o600);
                try { await file.writeFile(audio); await file.sync(); }
                finally { await file.close(); }
                try { await link(temporary, destination); }
                catch (error) {
                    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
                    // ACK loss/restart retries reuse a deterministic filename, never duplicate/overwrite.
                    const existing = await lstat(destination);
                    if (!existing.isFile() || existing.size !== audio.length ||
                        createHash('sha256').update(await readFile(destination)).digest('hex') !== digest) {
                        throw new Error('该录音编号已存在不同内容');
                    }
                }
                const stat = await lstat(destination);
                return { name, bytes: audio.length, durationMs, savedAt: stat.mtimeMs };
            } finally { await unlink(temporary).catch(() => {}); }
        })();
        pending.set(id, { digest, result });
        try { return await result; }
        finally { pending.delete(id); }
    };
}
