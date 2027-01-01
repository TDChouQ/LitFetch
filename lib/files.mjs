import fs from "node:fs";
import path from "node:path";

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Write JSON through a temporary file. Windows refuses the rename while another program has the file open: try for about a second. */
export function writeJsonFile(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (err) {
      if (i >= 5 || !["EPERM", "EBUSY", "EACCES"].includes(err?.code)) {
        fs.rmSync(tmp, { force: true });
        throw err;
      }
      pause(60 * (i + 1));
    }
  }
}

/** Run a short read-change-write so that two LitFetch processes cannot overwrite each other's change. */
export function withFileLock(file, change) {
  const lock = `${file}.lock`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (let i = 0; i < 60; i++) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch {
      // Left behind by a killed process? These changes take milliseconds.
      const age = Date.now() - (fs.statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
      if (age > 5000) fs.rmSync(lock, { recursive: true, force: true });
      else pause(25);
    }
  }
  try {
    return change();
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}
