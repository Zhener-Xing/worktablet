import { createAudioFeed } from '../../src/worktablet/audio_feed.ts';
import { readFile } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';

const [path, root, id] = process.argv.slice(2);
const frames = await readFile(path);
const feed = createAudioFeed(root,()=>{});
const identifier = Buffer.from(id,'hex');
const meter = (tick: number) => feed.meter(Buffer.concat([Buffer.from([253,255,tick,150]),identifier]));
meter(0);
for (let i=0; i<frames.length; i+=150) {
    const frame = frames.subarray(i,i+150);
    identifier.copy(frame,2);
    assert(await feed.voice(frame));
    if (frame.length === 150) {
        if ((i/150+1)%5 === 0) meter((i/150+1)/5);
        await wait(16);
    }
}
await feed.drain();
