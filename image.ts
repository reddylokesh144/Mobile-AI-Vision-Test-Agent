// Shrinks screenshots before they go to the vision model, so each call sends fewer image tokens and returns sooner.
// Coordinates are 0..1000, so a smaller image still gives the same tap targets. The full-size PNG is still saved in runs/.
// Uses ImageMagick (`magick`, or `convert` on older installs) when it is on PATH, on macOS and Linux alike.
// Without it, or if resizing fails, the original image is used as is. No extra install needed.
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findOnPath, runCommand } from './run-command.ts';
import type { Size } from './types.ts';

// Reads width and height from a PNG header. Null when the bytes are not a PNG (a test fixture, say).
export function pngSize(buf: Buffer): Size | null {
  if (buf.length < 24 || buf.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

export async function shrinkForModel(png: Buffer, maxSide = 1000): Promise<Buffer> {
  let dir: string | null = null;
  try {
    const tool = (await findOnPath('magick')) ? 'magick' : (await findOnPath('convert')) ? 'convert' : null;
    if (!tool) return png;
    dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), 'shot-'));
    const input = join(dir, 'in.png');
    const output = join(dir, 'out.png');
    await writeFile(input, png);
    // Fit inside a maxSide x maxSide box, keeping the aspect ratio (the same as the old sips -Z call).
    await runCommand(tool, [input, '-resize', `${maxSide}x${maxSide}`, output], 10_000);
    return await readFile(output);
  } catch {
    return png;
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
