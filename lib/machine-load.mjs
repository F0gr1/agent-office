import childProcess from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';

function read(getValue) {
  try {
    return getValue();
  } catch {
    return null;
  }
}

function validCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

async function diskFree() {
  try {
    const home = os.homedir();
    if (!home) return null;
    const { bavail, bsize, blocks } = await fs.statfs(home);
    if (!validCount(bavail) || !validCount(blocks) || bavail > blocks) return null;
    if (!validCount(bsize) || !bsize) return null;
    const bytes = bavail * bsize;
    return validCount(bytes) ? bytes : null;
  } catch {
    return null;
  }
}

function memoryPressure() {
  if (process.platform !== 'darwin') return 'unknown';
  return new Promise((resolve) => {
    childProcess.execFile(
      '/usr/sbin/sysctl',
      ['-n', 'kern.memorystatus_vm_pressure_level'],
      { timeout: 800, maxBuffer: 1024 },
      (error, stdout) => {
        if (error) return resolve('unknown');
        switch (stdout?.trim()) {
          case '1':
            return resolve('normal');
          case '2':
            return resolve('warning');
          case '4':
            return resolve('critical');
          default:
            return resolve('unknown');
        }
      },
    );
  }).catch(() => 'unknown');
}

// vm.swapusage reports the current allocation, not all free space on disk.
function swapFree() {
  if (process.platform !== 'darwin') return null;
  return new Promise((resolve) => {
    childProcess.execFile(
      '/usr/sbin/sysctl',
      ['-n', 'vm.swapusage'],
      { timeout: 800, maxBuffer: 1024 },
      (error, stdout) => {
        const match = stdout
          ?.trim()
          .match(
            /^total\s*=\s*(\d+(?:\.\d+)?)M\s+used\s*=\s*(\d+(?:\.\d+)?)M\s+free\s*=\s*(\d+(?:\.\d+)?)M(?:\s+\(encrypted\))?$/,
          );
        if (error || !match) return resolve(null);
        const [total, used, free] = match.slice(1).map(Number);
        const bytes = Math.floor(free * 1024 ** 2);
        // Each value is rounded to hundredths of a MiB by sysctl.
        resolve(
          validCount(bytes) &&
            free <= total &&
            used <= total &&
            Math.abs(used + free - total) < 0.02
            ? bytes
            : null,
        );
      },
    );
  }).catch(() => null);
}

function swapouts() {
  return new Promise((resolve) => {
    childProcess.execFile(
      '/usr/bin/vm_stat',
      [],
      { timeout: 800, maxBuffer: 8192 },
      (error, stdout) => {
        const count = Number(stdout?.match(/^Swapouts:\s+(\d+)\.?\s*$/m)?.[1]);
        resolve(!error && validCount(count) ? count : null);
      },
    );
  });
}

async function swapActivity() {
  if (process.platform !== 'darwin') return null;
  const before = await swapouts();
  if (before === null) return null;
  await delay(200);
  const after = await swapouts();
  return after !== null && after >= before ? after - before : null;
}

async function cpuUsage() {
  const start = os.cpus();
  await delay(200);
  const end = os.cpus();
  if (!Array.isArray(start) || !Array.isArray(end) || start.length !== end.length) return null;
  let total = 0;
  let idle = 0;
  for (let i = 0; i < start.length; i++) {
    for (const key of ['user', 'nice', 'sys', 'idle', 'irq']) {
      const before = start[i].times[key];
      const after = end[i].times[key];
      if (!validCount(before) || !validCount(after) || after < before) return null;
      total += after - before;
      if (key === 'idle') idle += after - before;
    }
  }
  return validCount(total) && total > 0 ? ((total - idle) / total) * 100 : null;
}

export async function sampleLoad() {
  const [cpuPercent, diskFreeBytes, pressure, swapOutPages, swapFreeBytes] = await Promise.all([
    cpuUsage().catch(() => null),
    diskFree(),
    memoryPressure(),
    swapActivity().catch(() => null),
    swapFree(),
  ]);
  const total = read(os.totalmem);
  const free = read(os.freemem);
  const totalBytes = validCount(total) && total > 0 ? total : null;
  const freeBytes = validCount(free) && (totalBytes === null || free <= totalBytes) ? free : null;
  // Count only OS-reported free memory. Reclaimable pages may overlap this value.
  const availableBytes = totalBytes === null ? null : freeBytes;
  return {
    totalBytes,
    freeBytes,
    availableBytes,
    pressure,
    cpuPercent,
    diskFreeBytes,
    swapOutPages,
    swapFreeBytes,
  };
}
