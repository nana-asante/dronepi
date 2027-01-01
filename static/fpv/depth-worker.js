// One persistent session. The caller permits only one outstanding inference.
import * as ort from "./ort.wasm.min.mjs";
import { DEPTH_WIDTH, DEPTH_HEIGHT } from "./depth-input.mjs";

ort.env.wasm.numThreads = 1;
let session;
self.onmessage = async ({data}) => {
  try {
    session ??= await ort.InferenceSession.create("/static/fpv/depth.onnx", {
      executionProviders: ["wasm"],
    });
    const input = new ort.Tensor("float32", data, [1, 3, DEPTH_HEIGHT, DEPTH_WIDTH]);
    const output = await session.run({[session.inputNames[0]]: input});
    const values = output[session.outputNames[0]].data.slice();
    postMessage(values, [values.buffer]);
  } catch (error) {
    postMessage({error: String(error)});
  }
};
