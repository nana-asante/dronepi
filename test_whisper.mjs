import {utteranceBuffer} from "./static/fpv/whisper.mjs";
import test from "node:test";
import assert from "node:assert/strict";
const silence=new Float32Array(512),sound=new Float32Array(512).fill(.2);
test("silence and a click never generate a request",()=>{
 const push=utteranceBuffer();
 for(let i=0;i<500;i++) assert.equal(push(i===30?sound:silence),undefined);
});
test("pause within a sentence preserves both parts and clips safely",()=>{
 const push=utteranceBuffer();
 for(let i=0;i<30;i++) push(silence);
 for(let i=0;i<40;i++) assert.equal(push(i>=10&&i<29?silence:sound),undefined);
 for(let i=0;i<26;i++) assert.equal(push(silence),undefined);
 const pcm=push(silence);
 assert.ok(pcm instanceof Int16Array);
 assert.equal(pcm.filter(v=>v>0).length,21*512);
});
test("long uninterrupted input is rejected as a whole",()=>{
 const push=utteranceBuffer();
 assert.throws(()=>{for(let i=0;i<800;i++)push(sound)},/too long/);
});
test("interruption fires once on sustained speech, preserving the start",()=>{
 let interruptions=0;
 const push=utteranceBuffer(()=>interruptions++);
 push(sound);
 push(sound);
 assert.equal(interruptions,0);
 push(sound);
 push(sound);
 assert.equal(interruptions,1);
 let pcm;
 for(let i=0;i<27;i++) pcm=push(silence);
 assert.equal(pcm.filter(v=>v>0).length,4*512);
});
