/**
 * The two things every JSONL store here needs from the filesystem, and got wrong alone.
 */
import {
  appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, rmSync, writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';

/**
 * Appends one row, starting a fresh line if the file ends part-way through one.
 *
 * A crash mid-append leaves a torn last line, and the next row was written straight onto the
 * end of it and lost with it on the next load. Observed: an `acknowledged` row glued to a torn
 * `answered` row, so after a restart the same reply was acknowledged again.
 */
export function appendRow(file, row) {
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${endsMidLine(file) ? '\n' : ''}${JSON.stringify(row)}\n`);
}

function endsMidLine(file) {
  let fd;
  try {
    fd = openSync(file, 'r');
    const { size } = fstatSync(fd);
    if (!size) return false;
    const last = Buffer.alloc(1);
    readSync(fd, last, 0, 1, size - 1);
    return last[0] !== 0x0a;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Runs `fn` only while no other live process holds `path`.
 *
 * Two collection passes at once — cron and a manual run — both read the same reply and both
 * acknowledged it. A holder that died without releasing is detected by its pid and replaced.
 *
 * @returns {Promise<{locked: true} | {locked: false, value: any}>}
 */
export async function withLock(path, fn) {
  if (heldHere.has(path) || !take(path)) return { locked: true };
  heldHere.add(path);
  try {
    return { locked: false, value: await fn() };
  } finally {
    heldHere.delete(path);
    try { rmSync(path, { force: true }); } catch { /* never created: see take() */ }
  }
}

/** Locks this process holds right now — so a file naming our own pid is otherwise stale. */
const heldHere = new Set();

function take(path, retry = true) {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, String(process.pid), { flag: 'wx' });
    return true;
  } catch (err) {
    // A lock that cannot be created at all means the store beside it cannot be written
    // either, and the store's own write check stops anything being posted. Not a reason to
    // stop the pass.
    // `mkdir` over a file reports EEXIST too; only the lock file itself existing means "held".
    if (err.code !== 'EEXIST' || err.syscall !== 'open') return true;
    let holder = 0;
    try { holder = Number(readFileSync(path, 'utf8')); } catch { /* released in between */ }
    // Our own pid on a lock we do not hold is a previous life of this process — a container
    // restarted with the state on a volume, where node is pid 1 every time. Read as alive, it
    // stopped reply collection for good.
    if (holder !== process.pid && alive(holder)) return false;
    // ponytail: two processes finding the same dead holder can both clear it; rename-based takeover if that ever matters
    try { rmSync(path, { force: true }); } catch { return true; }
    return retry && take(path, false);
  }
}

const alive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
};
