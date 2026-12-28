export const DEPTH_WIDTH = 294;
export const DEPTH_HEIGHT = 168;
const MIN_LUMA_MEAN = 14;
const MIN_LUMA_STD = 6;

/** Normalize an image into ImageNet float32 NCHW tensor while checking contrast and brightness. */
export function preprocessDepthInput(img) {
  const canvas =
    typeof OffscreenCanvas === "function"
      ? new OffscreenCanvas(DEPTH_WIDTH, DEPTH_HEIGHT)
      : document.createElement("canvas");
  canvas.width = DEPTH_WIDTH;
  canvas.height = DEPTH_HEIGHT;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(img, 0, 0, DEPTH_WIDTH, DEPTH_HEIGHT);

  const pixelCount = DEPTH_WIDTH * DEPTH_HEIGHT;
  const pixels = ctx.getImageData(0, 0, DEPTH_WIDTH, DEPTH_HEIGHT).data;
  let lumaSum = 0;
  let lumaSquares = 0;

  for (let i = 0; i < pixelCount; i++) {
    const luma =
      0.2126 * pixels[i * 4] +
      0.7152 * pixels[i * 4 + 1] +
      0.0722 * pixels[i * 4 + 2];
    lumaSum += luma;
    lumaSquares += luma * luma;
  }

  const lumaMean = lumaSum / pixelCount;
  const lumaStd = Math.sqrt(lumaSquares / pixelCount - lumaMean * lumaMean);
  if (lumaMean < MIN_LUMA_MEAN || lumaStd < MIN_LUMA_STD) {
    return {
      rejectedReason:
        lumaMean < MIN_LUMA_MEAN
          ? "Too dark for depth\nCheck the lens and scene lighting."
          : "Too little detail for depth\nPoint at a textured scene.",
    };
  }

  const buffer = new Float32Array(pixelCount * 3);
  const means = [0.485, 0.456, 0.406];
  const stds = [0.229, 0.224, 0.225];
  for (let i = 0; i < pixelCount; i++) {
    for (let ch = 0; ch < 3; ch++) {
      buffer[ch * pixelCount + i] =
        (pixels[4 * i + ch] / 255 - means[ch]) / stds[ch];
    }
  }

  return { pixels, buffer };
}
