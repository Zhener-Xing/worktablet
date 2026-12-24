import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { MAX_WAV_BYTES, validateRecording, createAudioStore } from '../src/worktablet/audio_recording.ts';
import { removePreviousCaptures } from '../src/worktablet/latest_capture.ts';
import { recording } from './fixtures/recording.ts';

test('录音只接受完整的20秒以内PCM WAV，拒绝超限、伪头、截断与其他格式', () => {
    const wav = recording();
    assert.equal(wav.length, MAX_WAV_BYTES);
    assert.equal(validateRecording(wav), 20000);
    assert.equal(validateRecording(recording(16000)), 1000);
    for (const bad of [recording(0), recording(320001), wav.subarray(0, wav.length-2), Buffer.alloc(20)]) {
        assert.throws(() => validateRecording(bad));
    }
    for (const offset of [0, 4, 8, 16, 20, 22, 24, 28, 32, 34, 36, 40]) {
        const bad = Buffer.from(wav); bad[offset] ^= 1;
        assert.throws(() => validateRecording(bad));
    }
});

test('录音原子保存且跨重启去重；冲突内容不覆盖，不进入照片清理目录', async t => {
    const output = await mkdtemp(join(tmpdir(), 'worktablet-audio-'));
    t.after(() => rm(output, { recursive: true, force: true }));
    const save = createAudioStore(output), wav = recording(), id = 'ab'.repeat(16);
    const [first, second] = await Promise.all([save(wav, id), save(wav, id)]);
    assert.deepEqual(first, second);
    assert.equal(first.durationMs, 20000);
    assert.deepEqual(await readdir(join(output, 'audio')), [`wifi-${id}.wav`]);
    assert.deepEqual(await readFile(join(output, 'audio', first.name)), wav);
    assert.equal((await stat(join(output, 'audio', first.name))).mode & 0o777, 0o600);
    assert.deepEqual(await createAudioStore(output)(wav, id), first);
    const changed = Buffer.from(wav); changed[50] ^= 1;
    await assert.rejects(save(changed, id));
    await assert.rejects(save(wav, '../../escape'));
    assert.deepEqual(await readFile(join(output, 'audio', first.name)), wav);
    const { mkdir } = await import('node:fs/promises');
    await mkdir(join(output, 'scanned'));
    await removePreviousCaptures(output, [first.name]);
    assert.deepEqual(await readdir(join(output, 'audio')), [first.name]);
});
