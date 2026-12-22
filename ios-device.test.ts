import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pngPixelSize } from '../src/ios-device.ts';
import { DeviceError } from '../src/types.ts';

test('pngPixelSize reads width and height from the PNG header', () => {
  const header = Buffer.alloc(33);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(header, 0);
  header.writeUInt32BE(13, 8); // IHDR length
  Buffer.from('IHDR').copy(header, 12);
  header.writeUInt32BE(1179, 16); // width in pixels (iPhone 15 Pro)
  header.writeUInt32BE(2556, 20); // height in pixels
  assert.deepEqual(pngPixelSize(header), { width: 1179, height: 2556 });
  assert.throws(() => pngPixelSize(Buffer.from('not a png at all, just bytes here!!')), DeviceError);
});
