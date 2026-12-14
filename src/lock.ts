// File locks. A lock is a file created with O_EXCL that holds the owner's pid and a note.
// A lock whose owner process is gone is stale and gets taken over.
import { mkdirSync, openSync, readFileSync, rmSync, writeSync, closeSync } from "node:fs";
import { dirname } from "node:path";

export type LockInfo = { pid: number; note: string; since: string };

/** Whether a process is still there. EPERM means the pid now belongs to another user's process:
 *  evalh always runs as you, so whatever held that pid is gone. */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function holder(path: string): LockInfo | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

/** Take the lock now, or return who holds it. */
export function tryLock(path: string, note: string): { release: () => void } | { heldBy: LockInfo } {
  mkdirSync(dirname(path), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, "wx", 0o600);
      writeSync(fd, JSON.stringify({ pid: process.pid, note, since: new Date().toISOString() }));
      closeSync(fd);
      let released = false;
      return {
        release: () => {
          if (!released) rmSync(path, { force: true });
          released = true;
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const info = holder(path);
      if (info && alive(info.pid)) return { heldBy: info };
      rmSync(path, { force: true }); // stale: its owner is gone
    }
  }
  return { heldBy: holder(path) ?? { pid: 0, note: "unknown", since: "" } };
}

/** Wait for the lock, calling onWait once while waiting. */
export async function waitLock(path: string, note: string, onWait?: (info: LockInfo) => void, pollMs = 2000) {
  let told = false;
  for (;;) {
    const result = tryLock(path, note);
    if ("release" in result) return result.release;
    if (!told) onWait?.(result.heldBy);
    told = true;
    await new Promise((done) => setTimeout(done, pollMs));
  }
}

/** Run fn while holding a short-lived lock (for read-modify-write of small files). */
export async function withLock<T>(path: string, fn: () => Promise<T> | T): Promise<T> {
  const release = await waitLock(path, "file update", undefined, 50);
  try {
    return await fn();
  } finally {
    release();
  }
}
