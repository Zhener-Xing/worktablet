import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createPhotoReceiver, saveJpeg, toBase64 } from '../src/worktablet/capture_image.ts';

// 用 Pillow 生成的 8x8 JPEG；不是随意拼出的测试字节。
const jpeg = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAIAAgDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwCnRRRX0x88f//Z', 'base64');
const endPacket = Uint8Array.of(0xff, 0xff);

function splitPhoto(photo: Uint8Array): Uint8Array[] {
    const packets: Uint8Array[] = [];
    for (let offset = 0, id = 0; offset < photo.length; offset += 200, id++) {
        packets.push(Uint8Array.from([id & 0xff, id >> 8, ...photo.slice(offset, offset + 200)]));
    }
    return packets;
}

function receivePhoto(receiver: ReturnType<typeof createPhotoReceiver>, photo: Uint8Array) {
    for (const packet of splitPhoto(photo)) {
        assert.equal(receiver.receivePacket(packet), null);
    }
    const completed = receiver.receivePacket(endPacket);
    assert.ok(completed);
    return completed;
}

test('真实 JPEG 拆包后还原，并以原始字节保存到本地', async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'worktablet-jpeg-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const photo = receivePhoto(createPhotoReceiver(), jpeg);
    const path = join(directory, 'photo.jpg');
    await saveJpeg(path, photo);
    const saved = await readFile(path);
    assert.deepEqual(saved, jpeg);
    assert.equal(createHash('sha256').update(saved).digest('hex'), createHash('sha256').update(jpeg).digest('hex'));
    await assert.rejects(saveJpeg(path, photo), { code: 'EEXIST' });
});

test('连续照片保持独立，前一张照片的字节不会被清空或改写', () => {
    const receiver = createPhotoReceiver();
    const first = receivePhoto(receiver, jpeg);
    const second = receivePhoto(receiver, jpeg);
    assert.notEqual(first, second);
    assert.deepEqual(Buffer.from(first), jpeg);
    assert.deepEqual(Buffer.from(second), jpeg);
    assert.equal(receiver.receivePacket(endPacket), null);
});

test('中间缺包或乱序时放弃照片，下一张完整照片仍可接收', () => {
    const receiver = createPhotoReceiver();
    const packets = splitPhoto(jpeg);
    assert.equal(receiver.receivePacket(packets[0]), null);
    for (const packet of packets.slice(2)) {
        assert.equal(receiver.receivePacket(packet), null);
    }
    assert.equal(receiver.receivePacket(endPacket), null);
    assert.deepEqual(Buffer.from(receivePhoto(receiver, jpeg)), jpeg);
});

test('短包、空载荷和断线重置后不会输出未完成照片', () => {
    const receiver = createPhotoReceiver();
    const firstPacket = splitPhoto(jpeg)[0];
    for (const malformed of [new Uint8Array(), Uint8Array.of(0), Uint8Array.of(1, 0)]) {
        receiver.receivePacket(firstPacket);
        assert.equal(receiver.receivePacket(malformed), null);
        assert.equal(receiver.receivePacket(endPacket), null);
    }
    receiver.receivePacket(firstPacket);
    receiver.reset();
    assert.equal(receiver.receivePacket(endPacket), null);
    assert.deepEqual(Buffer.from(receivePhoto(receiver, jpeg)), jpeg);
});

test('本地 Base64 帮助函数保留原始照片字节', () => {
    assert.deepEqual(Buffer.from(toBase64(jpeg), 'base64'), jpeg);
});
