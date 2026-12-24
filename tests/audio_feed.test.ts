import test from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { recording } from './fixtures/recording.ts';
import { createAudioFeed } from '../src/worktablet/audio_feed.ts';

test('meter events remain distinct from JPEG packets, preserve silence, and resolve to the exact saved WAV', async t => {
    const root = await mkdtemp(join(tmpdir(),'wg-meter-'));
    t.after(() => rm(root,{recursive:true,force:true}));
    let wakes = 0;
    const feed = createAudioFeed(root,() => { wakes++; });
    const id = '34'.repeat(16);
    const path = join(root,'.workbench-audio',id+'.json');
    const send = (tick:number, level:number) => feed.meter(Buffer.from([253,255,tick,level,...Buffer.from(id,'hex')]));
    const read = async () => { await feed.drain(); return JSON.parse(await readFile(path,'utf8')); };
    assert.equal(feed.meter(Buffer.from([254,255,1,2])),false);
    assert.equal(feed.meter(Buffer.from([255,255])),false);
    send(0,0); send(1,10); send(3,189); send(2,51);
    assert.deepEqual((await read()).levels,[10,0,189]);
    assert.equal((await read()).ms,240);
    send(251,3);
    assert.equal((await read()).state,'transferring');
    const audio = recording(320000); audio.fill(0,44);
    for (let i=44;i<44+2560;i+=4) { audio.writeInt16LE(-1500,i); audio.writeInt16LE(1500,i+2); }
    await feed.saved(id,audio,Date.now());
    send(253,3);
    const result = await read();
    assert.equal(result.state,'saved'); assert.equal(result.ms,20000);
    assert.equal(result.sourceSHA256, createHash('sha256').update(audio).digest('hex'));
    assert.equal(result.levels.length,250); assert.ok(result.levels[0]>100); assert.equal(result.levels[1],0);
    assert.equal((await stat(path)).mode & 0o777,0o600);
    assert.equal(wakes,1);
    await feed.saved(id, audio, 1);
    assert.equal((await read()).sourceSHA256, undefined);
});
test('stale metering, unavailable Wi-Fi and failed recording never appear as saved',async t=>{
    const root = await mkdtemp(join(tmpdir(),'wg-meter-'));
    t.after(() => rm(root,{recursive:true,force:true}));
    const feed = createAudioFeed(root,()=>{});
    const send = (n:number, tick:number) => feed.meter(Buffer.from([253,255,tick,3,...Buffer.alloc(16,n)]));
    send(1,0); feed.expire(Date.now()+4000); send(2,0); send(2,253); send(3,252);
    send(4,251); feed.expire(Date.now()+30000);
    await feed.drain();
    for (const [i,state] of ['interrupted','pending','failed','pending'].entries()) {
        const path = join(root,'.workbench-audio',Buffer.alloc(16,i+1).toString('hex')+'.json');
        assert.equal(JSON.parse(await readFile(path,'utf8')).state,state);
    }
});
