import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { publishWorkbenchPhoto, WORKBENCH_INBOX } from '../src/worktablet/workbench_photo_feed.ts';
const name = '2026-12-13T01-02-03-004Z-11111111-2222-3333-4444-555555555555.jpg';
const jpeg = await readFile(new URL('fixtures/sample.jpg', import.meta.url));

test('workbench handoff keeps complete, private image copies independent of original retention', async t => {
    const root = await mkdtemp(join(tmpdir(), 'worktablet-inbox-'));t.after(() => rm(root, {recursive:true,force:true}));
    await writeFile(join(root, name), jpeg);
    const event = await publishWorkbenchPhoto(root, name, jpeg, 1797123723004);
    await rm(join(root, name));
    const record = JSON.parse(await readFile(event, 'utf8'));
    assert.equal(record.name, name);assert.equal(record.id, 'worktablet-' + name);
    assert.deepEqual(Buffer.from(record.data, 'base64'), jpeg);
    assert.equal((await stat(event)).mode & 0o777, 0o600);
    assert.equal((await stat(join(root, WORKBENCH_INBOX))).mode & 0o777, 0o700);
    assert.ok((await readdir(join(root, WORKBENCH_INBOX))).every(path => path.endsWith('.json')));
});
test('workbench handoff rejects partial images, arbitrary filenames and substituted inboxes', async t => {
    const root = await mkdtemp(join(tmpdir(), 'worktablet-inbox-invalid-')),outside = await mkdtemp(join(tmpdir(), 'worktablet-inbox-outside-'));
    t.after(() => Promise.all([root,outside].map(path => rm(path, {recursive:true,force:true}))));
    await assert.rejects(publishWorkbenchPhoto(root, '../private.jpg', jpeg));
    await assert.rejects(publishWorkbenchPhoto(root, name, jpeg.subarray(0, 20)));
    await symlink(outside, join(root, WORKBENCH_INBOX));
    await assert.rejects(publishWorkbenchPhoto(root, name, jpeg));
    assert.deepEqual(await readdir(outside), []);
});
