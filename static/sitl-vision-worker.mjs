import * as ort from "./fpv/ort.wasm.min.mjs";
import {
  DEPTH_WIDTH as w,
  DEPTH_HEIGHT as h,
  preprocessDepthInput,
} from "./fpv/depth-input.mjs";
import { foreground } from "./sitl-vision.mjs";

ort.env.wasm.numThreads = 1;
const model = await ort.InferenceSession.create("/static/fpv/depth.onnx", {
  executionProviders: ["wasm"],
});
let previous;
while (true) {
  const started = performance.now();

  let image;
  try {
    const reply = await fetch("/sitl-camera", {
      headers: { "X-SITL-Camera": "preview" },
      cache: "no-store",
      signal: AbortSignal.timeout(1800),
    });
    if (!reply.ok) throw Error("Pi camera unavailable");
    const blob = await reply.blob();
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (
      previous?.length === bytes.length &&
      bytes.every((b, i) => b === previous[i])
    )
      throw Error("Repeated camera frame");
    previous = bytes;
    image = await createImageBitmap(blob);
    const { buffer, rejectedReason } = preprocessDepthInput(image);
    if (rejectedReason) throw Error(rejectedReason.split("\n")[0]);
    const out = await model.run({
      [model.inputNames[0]]: new ort.Tensor("float32", buffer, [1, 3, h, w]),
    });
    const result = foreground(out[model.outputNames[0]].data, w, h);
    const elapsed = performance.now() - started;
    if (elapsed > 2200) throw Error("Camera inference too slow");
    self.postMessage(
      { ...result, image, elapsed, at: performance.timeOrigin + started },
      [image],
    );
  } catch (e) {
    image?.close();
    self.postMessage({ error: e.message });
    break;
  }
  await new Promise((resolve) =>
    setTimeout(resolve, Math.max(0, 200 - (performance.now() - started))),
  );
}
