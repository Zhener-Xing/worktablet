import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { previousCaptures, removePreviousCaptures } from '../src/worktablet/latest_capture.ts';

const name = (n: number) => `2026-10-12T12-21-07-00${n}Z-41cb6ff5-7e15-474c-b48d-6ecc1fcc636d.jpg`;
test('retention removes old originals and whole result folders but preserves later arrivals and unrelated files', async t => {
    const root = await mkdtemp(join(tmpdir(), 'worktablet-retention-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const scanned = join(root, 'scanned'); await mkdir(scanned);
    for (const n of [1, 2]) await writeFile(join(root, name(n)), 'photo');
    await writeFile(join(root, '.bridge-token'), 'keep');
    await writeFile(join(root, 'my-photo.jpg'), 'keep');
    const previous = await previousCaptures(root, name(2));
    assert.deepEqual(previous, [name(1)]);
    // Arrival after the snapshot must survive even if cleanup happens later.
    await writeFile(join(root, name(3)), 'queued photo');
    for (const n of [1, 2, 3]) {
        const folder = join(scanned, name(n).slice(0, -4) + '-1234abcd');
        await mkdir(join(folder, 'nested'), { recursive: true });
        await writeFile(join(folder, 'nested/result.png'), 'result');
    }
    await mkdir(join(scanned, 'manual-import'));
    const outside = join(root, 'outside'); await mkdir(outside);
    await writeFile(join(outside, 'keep'), 'untouched');
    await symlink(outside, join(scanned, name(1).slice(0, -4) + '-1234aaaa'));
    await removePreviousCaptures(root, [...previous, '../outside']);
    assert.ok(!(await readdir(root)).includes(name(1)));
    assert.ok(!(await readdir(scanned)).includes(name(1).slice(0, -4) + '-1234abcd'));
    assert.equal(await readFile(join(root, name(3)), 'utf8'), 'queued photo');
    assert.equal(await readFile(join(root, '.bridge-token'), 'utf8'), 'keep');
    assert.equal(await readFile(join(root, 'my-photo.jpg'), 'utf8'), 'keep');
    assert.equal(await readFile(join(outside, 'keep'), 'utf8'), 'untouched');
    assert.ok((await readdir(scanned)).includes('manual-import'));
});

test('a symlinked results root never triggers recursive cleanup', async t => {
    const root = await mkdtemp(join(tmpdir(), 'worktablet-retention-link-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, 'outside'));
    await symlink(join(root, 'outside'), join(root, 'scanned'));
    await writeFile(join(root, name(1)), 'keep');
    await assert.rejects(removePreviousCaptures(root, [name(1)]), /普通文件夹/);
    assert.equal(await readFile(join(root, name(1)), 'utf8'), 'keep');
});
