import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createAudioFeed } from '../src/worktablet/audio_feed.ts';
import { validateRecording } from '../src/worktablet/audio_recording.ts';
import { VoiceStream } from '../src/worktablet/voice_stream.ts';

const id = 'fa'.repeat(16);
function frame(index: number, end=false) {
    const packet = Buffer.alloc(end ? 22 : 150);
    packet.writeUInt16LE(end ? 0xfffb : 0xfffc);
    packet.write(id,2,'hex'); packet.writeUInt32LE(512*index,18);
    return packet;
}

test('live voice publishes private prefixes before release and commits only a complete utterance', async t => {
    const root = await mkdtemp(join(tmpdir(),'wg-stream-'));
    t.after(()=>rm(root,{recursive:true,force:true}));
    const feed = createAudioFeed(root,()=>{});
    const prefix = join(root,'.workbench-audio',id+'.pcm');
    const saved = join(root,'audio','wifi-'+id+'.wav');
    const event = async () => JSON.parse(await readFile(join(root,'.workbench-audio',id+'.json'),'utf8'));
    for (let i=0;i<5;i++) await feed.voice(frame(i));
    feed.meter(Buffer.concat([Buffer.from([253,255,1,72]),Buffer.from(id,'hex')]));
    await feed.drain();
    assert.equal((await event()).liveBytes,2560);
    assert.equal((await stat(prefix)).mode & 0o777,0o600);
    assert.equal((await stat(prefix)).size,2560);
    await assert.rejects(stat(saved));
    await feed.voice(frame(5));
    await feed.voice(frame(6,true));
    assert.equal(validateRecording(await readFile(saved)),96);
    assert.equal((await event()).streamed,true);
    assert.equal((await event()).state,'saved');
    const fallback = await readFile(saved);
    fallback[100] ^= 1;
    await rm(saved);
    assert.equal((await feed.wifi(fallback,id)).durationMs,96);
    await assert.rejects(stat(saved));
    assert.equal((await event()).streamed,true);
    assert.equal(await feed.voice(Buffer.from([0,0,1])),false);
});

test('missing, duplicate, overlong and misidentified frames never complete a live utterance',async t=>{
    const root = await mkdtemp(join(tmpdir(),'wg-stream-bad-'));
    t.after(()=>rm(root,{recursive:true,force:true}));
    const feed = createAudioFeed(root,()=>{});
    for (const packet of [frame(0),frame(2),frame(3,true)]) await feed.voice(packet);
    await feed.drain();
    await assert.rejects(stat(join(root,'audio','wifi-'+id+'.wav')));
    const v = new VoiceStream(root,id);
    v.append(frame(0));
    assert.throws(()=>v.append(frame(0)));
    const other=frame(1); other[2]=0;
    assert.throws(()=>v.append(other));
    assert.throws(()=>v.finish(frame(2,true)));
    for (let i=1;i<1250;i++) v.append(frame(i));
    assert.throws(()=>v.append(frame(1250)));
    assert.equal(validateRecording(v.finish(frame(1250,true))),20000);
});
