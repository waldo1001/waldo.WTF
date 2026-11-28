import * as fs from "node:fs/promises";
import * as path from "node:path";
import chokidar from "chokidar";
import type { FileSystem } from "./fs.js";

export async function moveAcrossDevices(
  from: string,
  to: string,
  rename: (from: string, to: string) => Promise<void>,
): Promise<void> {
  try {
    await rename(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
    await fs.copyFile(from, to);
    await fs.unlink(from);
  }
}

function compileGlob(glob: string): (name: string) => boolean {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const regex = new RegExp("^" + escaped.replace(/\*/g, ".*") + "$");
  return (name) => regex.test(name);
}

/**
 * Watch `dir` (depth 0) for new files whose basename matches `glob`.
 * `onReady` fires once chokidar has finished its initial scan; files created
 * before that are treated as initial and not reported (ignoreInitial).
 * Returns a function that closes the watcher.
 */
export function watchDir(
  dir: string,
  glob: string,
  onEvent: (fullPath: string) => void,
  onReady?: () => void,
): () => void {
  const matches = compileGlob(glob);
  const watcher = chokidar.watch(dir, {
    ignoreInitial: true,
    depth: 0,
    awaitWriteFinish: {
      stabilityThreshold: 500,
      pollInterval: 100,
    },
  });
  const handle = (fullPath: string): void => {
    const name = path.basename(fullPath);
    if (matches(name)) onEvent(fullPath);
  };
  watcher.on("add", handle);
  if (onReady !== undefined) watcher.on("ready", onReady);
  return () => {
    void watcher.close();
  };
}

export const nodeFileSystem: FileSystem = {
  async readFile(p) {
    return fs.readFile(p);
  },
  async writeFile(p, data, mode) {
    await fs.mkdir(path.dirname(p), { recursive: true });
    await fs.writeFile(p, data, { mode });
  },
  async rename(from, to) {
    await moveAcrossDevices(from, to, fs.rename);
  },
  async mkdir(p) {
    await fs.mkdir(p, { recursive: true });
  },
  async exists(p) {
    try {
      await fs.stat(p);
      return true;
    } catch {
      return false;
    }
  },
  watch(dir, glob, onEvent) {
    return watchDir(dir, glob, onEvent);
  },
  async listDir(p) {
    return fs.readdir(p);
  },
};
