// Commit helper (S3 round-5 fix): the process that HOLDS the flock
// performs the actual credential writes. This is what makes a commit
// inseparable from lock ownership: the parent never writes the
// credential file directly, so once the holder is dead there is no
// write path left for a stale transaction to overwrite a new
// holder's commit — no check-then-write window, no reliance on the
// parent's event loop having processed the holder's death notice.
//
// Protocol (one JSON object per line on stdin, one reply per line):
//   request:  {"path": "<credential file>", "content": "<full file text>"}
//   reply:    "OK" on success, "ERR <single-line message>" on failure.
// The helper prints "READY" on start (flock runs it only after
// acquiring, so READY proves the lock is held), writes atomically
// (temp file in the same directory + fsync + rename + dir fsync,
// mirroring persistence/durable-fs.ts without importing it — this
// file must stay dependency-free so it runs as plain JS from both
// src/ and dist/), and exits on stdin EOF.
//
// Usage: flock --exclusive --nonblock <lock> node commit-helper.mjs
//   --lock-id <credential id>   (the id is only an identifier for
//   diagnostics and tests; the helper ignores it.)

import { closeSync, fsyncSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { stdin, stdout } from 'node:process';

function writeAtomic(path, content) {
  const dir = dirname(path);
  const tmp = join(dir, `.witan-commit-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`);
  try {
    const fd = openSync(tmp, 'w', 0o600);
    try {
      writeFileSync(fd, content);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
    const dfd = openSync(dir, 'r');
    try {
      fsyncSync(dfd);
    } finally {
      closeSync(dfd);
    }
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Best effort; the temp file is inert.
    }
    throw err;
  }
}

stdout.write('READY\n');

let buf = '';
stdin.setEncoding('utf8');
stdin.on('data', (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf('\n')) !== -1) {
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    if (line === '') continue;
    try {
      const req = JSON.parse(line);
      writeAtomic(req.path, req.content);
      stdout.write('OK\n');
    } catch (err) {
      const msg = String(err && err.message ? err.message : err).replace(/[\r\n]+/g, ' ');
      stdout.write(`ERR ${msg}\n`);
    }
  }
});
stdin.on('end', () => process.exit(0));
