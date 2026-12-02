import { describe, it, expect } from 'vitest';
import sharp from 'sharp';
import { isDisplayAsleep } from './screen-state';

const png = (draw: (x: number, y: number) => [number, number, number], alpha = false) => {
  const w = 60;
  const h = 130;
  const ch = alpha ? 4 : 3;
  const data = Buffer.alloc(w * h * ch);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const [r, g, b] = draw(x, y);
    const i = (y * w + x) * ch;
    data[i] = r; data[i + 1] = g; data[i + 2] = b;
    if (alpha) data[i + 3] = 255;
  }
  return sharp(data, { raw: { width: w, height: h, channels: ch } }).png().toBuffer();
};

describe('isDisplayAsleep', () => {
  it('is true for the all-black frame an asleep iPhone returns', async () => {
    expect(await isDisplayAsleep(await png(() => [0, 0, 0]))).toBe(true);
    expect(await isDisplayAsleep(await png(() => [0, 0, 0], true))).toBe(true); // opaque alpha is not brightness
  });

  it('is false for a lock screen on a black wallpaper: the clock is lit', async () => {
    expect(await isDisplayAsleep(await png((x, y) => (y > 20 && y < 30 && x > 20 && x < 40 ? [255, 255, 255] : [0, 0, 0])))).toBe(false);
  });

  it('is false for a dim but lit screen', async () => {
    expect(await isDisplayAsleep(await png(() => [30, 30, 40]))).toBe(false);
  });
});
