import { randomUUID } from 'node:crypto';
import { mkdir, lstat, writeFile, rename, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';

const captureName = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.jpg$/;
const eventName = /^photo-\d{13}-[0-9a-f-]{36}\.json$/;
export const WORKBENCH_INBOX = '.workbench-inbox';

// A private durable handoff, independent of scan/retention and never served over HTTP.
// The desktop acknowledges an event only after its own image copy is persisted.
export async function publishWorkbenchPhoto(output: string, name: string, photo: Uint8Array, receivedAt = Date.now()): Promise<string> {
    if (!captureName.test(name) || photo.length < 4 || photo.length > 4 * 1024 * 1024 ||
        photo[0] !== 0xff || photo[1] !== 0xd8 || photo[photo.length - 2] !== 0xff || photo[photo.length - 1] !== 0xd9) {
        throw new Error('Invalid workbench photo');
    }
    const inbox = join(output, WORKBENCH_INBOX);
    await mkdir(inbox, { recursive: true, mode: 0o700 });
    const directory = await lstat(inbox);
    if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error('Invalid workbench inbox');
    const stamp = Math.trunc(receivedAt), filename = `photo-${stamp}-${randomUUID()}.json`;
    const temporary = join(inbox, `${filename}.partial`), destination = join(inbox, filename);
    try {
        await writeFile(temporary, JSON.stringify({ version: 1, id: `worktablet-${name}`, name,
            receivedAt: stamp, type: 'image/jpeg', data: Buffer.from(photo).toString('base64') }), { flag: 'wx', mode: 0o600 });
        await rename(temporary, destination);
    } catch (error) { await unlink(temporary).catch(() => {}); throw error; }
    // Bound only unacknowledged handoff copies; displayed photos live in the notebook.
    const entries = await readdir(inbox, { withFileTypes: true });
    const pending: { name: string; bytes: number }[] = [];
    for (const entry of entries) if (entry.isFile() && eventName.test(entry.name)) {
        try { pending.push({ name: entry.name, bytes: (await lstat(join(inbox, entry.name))).size }); } catch { /* acknowledged concurrently */ }
    }
    pending.sort((a, b) => a.name.localeCompare(b.name));
    let bytes = pending.reduce((sum, entry) => sum + entry.bytes, 0), count = pending.length;
    for (const entry of pending) {
        if (count <= 200 && bytes <= 128 * 1024 * 1024) break;
        if (entry.name === filename) continue;
        await unlink(join(inbox, entry.name)).catch(() => {}); bytes -= entry.bytes; count--;
    }
    return destination;
}
