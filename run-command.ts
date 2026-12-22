// Runs external tools (adb, xcrun, idb) and turns failures into readable DeviceError messages.
import { execFile } from 'node:child_process';
import { DeviceError } from './types.ts';

// Waits for the given number of milliseconds.
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function runCommand(file: string, args: string[], timeoutMs: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { encoding: 'buffer', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          reject(new DeviceError(`"${file}" was not found on PATH. Install it first (see the README setup section).`));
          return;
        }
        const detail = Buffer.isBuffer(stderr) ? stderr.toString().trim() : '';
        reject(new DeviceError(`${file} ${args.join(' ')} failed: ${detail || err.message}`));
        return;
      }
      resolve(stdout as Buffer);
    });
  });
}

// Returns the full path of a tool on PATH, or null. Uses `where` on Windows and `which` elsewhere.
export function findOnPath(tool: string): Promise<string | null> {
  const finder = process.platform === 'win32' ? 'where' : 'which';
  return new Promise((resolve) => {
    execFile(finder, [tool], { encoding: 'utf8', timeout: 5_000 }, (err, stdout) => {
      if (err) resolve(null);
      else resolve(stdout.split(/\r?\n/)[0].trim() || null);
    });
  });
}
