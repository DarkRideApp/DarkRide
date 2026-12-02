import sharp from 'sharp';

/**
 * The brightest a colour channel may be for the frame to count as the display
 * being off. An asleep iPhone's screenshot is pure black (an iPhone 13 mini on
 * iOS 27.2.1 returned a 1125x2436 all-black PNG, 2026-12-02); a lit screen,
 * even the lock screen on a black wallpaper, has the clock in white.
 */
export const ASLEEP_MAX_CHANNEL = 16;

/** Whether a screenshot shows the display off: no pixel brighter than ASLEEP_MAX_CHANNEL. */
export async function isDisplayAsleep(png: Buffer): Promise<boolean> {
  const { channels } = await sharp(png).stats();
  // Colour channels only: an alpha channel is 255 throughout.
  const colour = channels.slice(0, Math.min(3, channels.length));
  return colour.every((c) => c.max <= ASLEEP_MAX_CHANNEL);
}
