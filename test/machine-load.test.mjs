import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import { sampleLoad } from '../lib/machine-load.mjs';

function core(user, idle) {
  return { times: { user, idle, sys: 0, nice: 0, irq: 0 } };
}

function fixture(t, level = '1') {
  const data = {
    total: 1024,
    free: 256,
    samples: [
      [core(10, 20), core(30, 40)],
      [core(20, 50), core(40, 70)],
    ],
    disk: { bavail: 3, bfree: 5, bsize: 4096, blocks: 10 },
  };
  t.mock.method(os, 'totalmem', () => data.total);
  t.mock.method(os, 'freemem', () => data.free);
  t.mock.method(os, 'cpus', () => data.samples.shift());
  t.mock.method(os, 'homedir', () => '/home/example');
  data.stat = t.mock.method(fs, 'statfs', async () => data.disk);
  data.exec = t.mock.method(childProcess, 'execFile', (file, args, options, done) =>
    done(level === null ? new Error('denied') : null, level ?? '1'),
  );
  return data;
}

const mac = process.platform === 'darwin';

test('reports CPU deltas, free memory once and available home blocks', async (t) => {
  const data = fixture(t, '1\n');
  assert.deepEqual(await sampleLoad(), {
    totalBytes: 1024,
    freeBytes: 256,
    availableBytes: 256,
    swapOutPages: null,
    swapFreeBytes: null,
    pressure: mac ? 'normal' : 'unknown',
    cpuPercent: 25,
    diskFreeBytes: 12288,
  });
  assert.equal(data.stat.mock.calls[0].arguments[0], '/home/example');
  assert.equal(data.exec.mock.callCount(), mac ? 3 : 0);
  if (mac) {
    const [file, args, options] = data.exec.mock.calls[0].arguments;
    assert.equal(file, '/usr/sbin/sysctl');
    assert.deepEqual(args, ['-n', 'kern.memorystatus_vm_pressure_level']);
    assert.ok(options.timeout > 0 && options.timeout < 2000);
  }
});

test('preserves measured zeros', async (t) => {
  const data = fixture(t, '2');
  data.free = data.disk.bavail = 0;
  data.samples = [[core(1, 1)], [core(1, 2)]];
  assert.deepEqual(await sampleLoad(), {
    totalBytes: 1024,
    freeBytes: 0,
    availableBytes: 0,
    swapOutPages: null,
    swapFreeBytes: null,
    pressure: mac ? 'warning' : 'unknown',
    cpuPercent: 0,
    diskFreeBytes: 0,
  });
});

test('rejects inconsistent memory, counter rollback and invalid disk size', async (t) => {
  const data = fixture(t, '4');
  data.free = 1025;
  data.disk.bsize = 0;
  data.samples = [[core(2, 1)], [core(1, 10)]];
  assert.deepEqual(await sampleLoad(), {
    totalBytes: 1024,
    freeBytes: null,
    availableBytes: null,
    swapOutPages: null,
    swapFreeBytes: null,
    pressure: mac ? 'critical' : 'unknown',
    cpuPercent: null,
    diskFreeBytes: null,
  });
});

const missing = {
  swapOutPages: null,
  swapFreeBytes: null,
  totalBytes: null,
  freeBytes: null,
  availableBytes: null,
  pressure: 'unknown',
  cpuPercent: null,
  diskFreeBytes: null,
};

test('uses the increase in swapouts across the sampling interval', { skip: !mac }, async (t) => {
  const data = fixture(t);
  const samples = ['Swapouts:              800.\n', 'Swapouts:              813.\n'];
  data.exec.mock.mockImplementation((file, args, options, done) =>
    done(null, file.endsWith('vm_stat') ? samples.shift() : '1'),
  );
  const sample = await sampleLoad();
  assert.equal(sample.swapOutPages, 13);
  assert.equal(sample.pressure, 'normal');
});

test(
  'macOS swap capacity stays separate from RAM and malformed readings fail closed',
  { skip: !mac },
  async (t) => {
    const data = fixture(t);
    const readings = [
      [
        'total = 2048.00M  used = 593.38M  free = 1454.62M  (encrypted)\n',
        Math.floor(1454.62 * 1024 ** 2),
      ],
      ['total = 1024.00M used = 512.00M free = 512.00M', 512 * 1024 ** 2],
      ['total = 0.00M used = 0.00M free = 0.00M', 0],
      ['total = 1024.00M used = 800.00M free = 512.00M', null],
      ['total = 1024.00M used = 0.00M free = 1024.00K', null],
      ['total = 1024.00M used = 0.00M free = 1024.00M', null, Error('denied')],
    ];
    for (const [stdout, expected, error] of readings) {
      data.exec.mock.mockImplementation((file, args, options, done) =>
        args[1] === 'vm.swapusage' ? done(error, stdout) : done(null, '1'),
      );
      data.samples = [[core(0, 1)], [core(0, 2)]];
      const sample = await sampleLoad();
      assert.equal(sample.swapFreeBytes, expected);
      assert.equal(sample.availableBytes, 256);
      assert.equal(sample.pressure, 'normal');
    }
  },
);

test('rejects nonfinite values, overflow, unrecognized pressure and zero elapsed ticks', async (t) => {
  const data = fixture(t, '1 extra');
  data.total = Infinity;
  data.free = NaN;
  data.disk.bsize = Number.MAX_SAFE_INTEGER;
  data.samples = [[core(1, 1)], [core(1, 1)]];
  assert.deepEqual(await sampleLoad(), missing);
});

test('rejects negative and incomplete readings', async (t) => {
  const data = fixture(t, '0');
  data.total = 0;
  data.free = data.disk.bavail = -1;
  data.samples = [[core(1, 1)], [core(NaN, 2)]];
  assert.deepEqual(await sampleLoad(), missing);
});

test('isolates OS failures and ignores stdout on command error', async (t) => {
  fixture(t, null);
  const fail = () => {
    throw new Error('unavailable');
  };
  for (const key of ['cpus', 'totalmem', 'freemem']) os[key].mock.mockImplementation(fail);
  fs.statfs.mock.mockImplementation(async () => fail());
  assert.deepEqual(await sampleLoad(), missing);
});
