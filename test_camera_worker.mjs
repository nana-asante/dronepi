import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { setImmediate as tick } from "node:timers/promises";

const script = readFileSync(new URL("./tools/handoff/camera-worker.js", import.meta.url), "utf8");
const jpeg = n => Uint8Array.of(255, 216, n, 255, 217);

function fixture() {
  let input;
  const stream = new ReadableStream({start(controller) {input = controller;}});
  const messages = [], painted = [], requests = [];
  const worker = vm.createContext({
    Blob, AbortController,
    fetch: async url => {
      requests.push(url);
      return {ok:true, body:stream};
    },
    postMessage: message => messages.push(message),
    createImageBitmap: async blob => ({
      id:new Uint8Array(await blob.arrayBuffer())[2], width:1, height:1, close() {},
    }),
    setTimeout: () => 1, clearTimeout() {},
  });
  vm.runInContext(script, worker);
  worker.onmessage({data:{canvas:{getContext() {
    return {drawImage(bitmap) {painted.push(bitmap.id);}};
  }}}});
  return {worker, messages, painted, requests, input};
}

test("camera accepts split markers and renders without acknowledgements from the dashboard", async () => {
  const {input, painted, requests, messages, worker} = fixture();
  for (let i = 1; i <= 20; i++) {
    const frame = jpeg(i);
    input.enqueue(frame.slice(0,1));
    input.enqueue(frame.slice(1,-1));
    input.enqueue(frame.slice(-1));
    await tick();
  }
  assert.deepEqual(painted, Array.from({length:20}, (_,i) => i+1));
  assert.equal(requests.length, 1);
  assert.match(requests[0], /^\/stream\?camera=/);
  assert.equal(messages.length, 1);
  worker.onmessage({data:"ready"});
  assert.equal(messages.length, 2);
  assert.deepEqual(new Uint8Array(await messages[1].jpeg.arrayBuffer()), jpeg(20));
  input.close();
  await tick();
  assert.equal(messages.at(-1).reason, "Stream closed");
});

test("incomplete or oversized JPEG cannot grow indefinitely", async () => {
  const {input, messages, painted} = fixture();
  input.enqueue(Uint8Array.of(255, 216));
  input.enqueue(new Uint8Array(4 * 1024 * 1024));
  await tick();
  assert.deepEqual(painted, []);
  assert.equal(messages[0].reason, "Oversize frame");
});

test("background and simulation consume frames without rendering, then resume on the same request", async () => {
  const {input, painted, requests, messages, worker} = fixture();
  input.enqueue(jpeg(1));
  await tick();
  worker.onmessage({data:{present:false}});
  worker.onmessage({data:"ready"});
  for (let i = 2; i < 100; i++) input.enqueue(jpeg(i));
  await tick();
  assert.deepEqual(painted, [1]);
  assert.equal(messages.length, 1);
  worker.onmessage({data:{present:true}});
  input.enqueue(jpeg(100));
  await tick();
  assert.deepEqual(painted, [1, 100]);
  assert.equal(messages.length, 2);
  assert.equal(requests.length, 1);
  input.close();
});
