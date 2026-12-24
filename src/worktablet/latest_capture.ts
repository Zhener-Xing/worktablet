import { lstat, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

// Only receiver-owned names are eligible. User imports and service credentials
// in the same directory must never be swept up by automatic retention.
const captureName = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.jpg$/;

export async function previousCaptures(output: string, current: string): Promise<string[]> {
    return (await readdir(output, { withFileTypes: true }))
        .filter(entry => entry.isFile() && captureName.test(entry.name) && entry.name !== current)
        .map(entry => entry.name);
}

export async function removePreviousCaptures(output: string, previous: string[]): Promise<void> {
    const names = new Set(previous.filter(name => captureName.test(name)));
    const stems = new Set([...names].map(name => name.slice(0, -4)));
    const scanned = join(output, 'scanned');
    // No following a substituted results-root symlink during recursive cleanup.
    const stat = await lstat(scanned);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('处理目录不是普通文件夹，已跳过清理');
    for (const entry of await readdir(scanned, { withFileTypes: true })) {
        const match = /^(.*)-[0-9a-f]{8}$/.exec(entry.name);
        if (entry.isDirectory() && match && stems.has(match[1])) {
            await rm(join(scanned, entry.name), { recursive: true, force: true });
        }
    }
    for (const name of names) await rm(join(output, name), { force: true });
}
