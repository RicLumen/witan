/** Linux-only process groups for the smoke tool; never used by production providers. */
import { spawn } from 'node:child_process';
import { readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

function groupAlive(pid) {
  if (!pid) return false;
  try { process.kill(-pid, 0); }
  catch (error) { if (error.code === 'ESRCH') return false; throw error; }
  // Orphan zombies cannot execute or hold pipes. Their waitpid belongs to the OS
  // reaper. Map namespace PIDs instead of assuming /proc directory IDs match ours.
  const namespace = readlinkSync('/proc/self/ns/pid');
  let found = false;
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    let status;
    try {
      if (readlinkSync('/proc/' + entry + '/ns/pid') !== namespace) continue;
      status = readFileSync('/proc/' + entry + '/status', 'utf8');
    } catch (error) {
      // Unrelated processes may hide procfs metadata. If none of our group is
      // visible, the kill(0) fallback below remains conservative.
      if (['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(error.code)) continue;
      throw error;
    }
    const groups = status.match(/^NSpgid:\s+(.+)$/m)?.[1].trim().split(/\s+/);
    if (Number(groups?.at(-1)) !== pid) continue;
    found = true;
    if (!/^State:\s+[ZX]/m.test(status)) return true;
  }
  if (found) return false;
  // Missing visibility is not proof that the group exited.
  try { process.kill(-pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}

export function launchManaged(command, args, { label, onFailure, onExit = () => {},
  onStdout = () => {}, onStderr = () => {}, maxOutputBytes = 64 * 1024, env = undefined }) {
  if (process.platform !== 'linux') throw new Error('Smoke process-group supervision currently requires Linux');
  const child = spawn(command, args, { detached: true, stdio: ['pipe', 'pipe', 'pipe'], ...(env ? { env } : {}) });
  let exited = false, closed = false, finish;
  let output = '', errorOutput = '';
  let cleanupPromise;
  const result = new Promise(resolve => { finish = resolve; });
  child.once('error', error => { exited = true; onFailure(error); finish({ error }); });
  child.once('exit', (code, signal) => {
    exited = true;
    finish({ code, signal });
    onExit(code, signal);
  });
  child.once('close', () => { closed = true; });
  child.stdin.on('error', onFailure);
  for (const [name, stream, consume] of [
    ['stdout', child.stdout, onStdout], ['stderr', child.stderr, onStderr],
  ]) {
    let bytes = 0;
    stream.setEncoding('utf8');
    stream.on('error', onFailure);
    stream.on('data', chunk => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > maxOutputBytes) {
        onFailure(new Error(label + ' ' + name + ' exceeded ' + maxOutputBytes + ' bytes'));
        return; // Drain without retaining any more output.
      }
      if (name === 'stdout') output += chunk;
      else errorOutput += chunk;
      try { consume(chunk); } catch (error) { onFailure(error); }
    });
  }
  const cleanup = () => cleanupPromise ??= (async () => {
    const errors = [];
    const record = error => {
      if (!errors.some(prior => prior.code === error.code && prior.message === error.message)) errors.push(error);
    };
    const done = () => {
      try { return !groupAlive(child.pid) && exited && closed; }
      catch (error) { record(error); return false; }
    };
    try {
      try {
        if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end();
      } catch (error) { onFailure(error); record(error); }
      // The leader's exit/close do not prove that descendants have exited.
      for (const [signal, milliseconds] of [[null, 1000], ['SIGTERM', 500], ['SIGKILL', 1000]]) {
        if (done()) break;
        if (signal && child.pid) {
          try { process.kill(-child.pid, signal); }
          catch (error) { if (error.code !== 'ESRCH') record(error); }
        }
        const deadline = performance.now() + milliseconds;
        while (!done() && performance.now() < deadline) await delay(20);
      }
      if (!done()) record(new Error(label + ' group or inherited pipes did not finish after SIGKILL'));
      if (errors.length) throw new AggregateError(errors, label + ' cleanup failed: ' + errors.map(error => error.message).join('; '));
    } finally {
      // Even an escaped setsid descendant or a kill permission error must not
      // keep this Node host referenced forever. Such cleanup is reported failed.
      child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy(); child.unref();
    }
  })();
  return { child, exited: result, cleanup, get stdout() { return output; }, get stderr() { return errorOutput; } };
}
