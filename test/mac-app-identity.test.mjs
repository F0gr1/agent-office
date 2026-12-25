import assert from 'node:assert/strict';
import test from 'node:test';
import { appLauncher } from '../scripts/mac-app-identity.mjs';

// Thin 64-bit MH_EXECUTE with LC_MAIN, LC_UUID and a few bytes of payload.
function launcher() {
  const image = Buffer.alloc(88);
  image.writeUInt32LE(0xfeedfacf, 0);
  image.writeUInt32LE(2, 12);
  image.writeUInt32LE(2, 16);
  image.writeUInt32LE(48, 20);
  image.writeUInt32LE(0x80000028, 32);
  image.writeUInt32LE(24, 36);
  image.writeUInt32LE(0x1b, 56);
  image.writeUInt32LE(24, 60);
  image.fill(0x41, 64, 80);
  return image;
}

test('アプリのUUIDはElectronと異なり、同じ配布元とバンドルIDで再現する', () => {
  const original = launcher();
  const office = appLauncher(original, 'jp.agentoffice.local');
  const id = (binary) => binary.subarray(64, 80);
  assert.deepEqual(original, launcher());
  assert.deepEqual(office.subarray(0, 64), original.subarray(0, 64));
  assert.deepEqual(office.subarray(80), original.subarray(80));
  assert.notDeepEqual(id(office), id(original));
  assert.deepEqual(office, appLauncher(launcher(), 'jp.agentoffice.local'));
  assert.notDeepEqual(id(office), id(appLauncher(original, 'other.app')));
  original[64]++;
  assert.notDeepEqual(id(office), id(appLauncher(original, 'jp.agentoffice.local')));
  assert.equal(office[70] >>> 4, 8);
  assert.equal(office[72] >>> 6, 2);
});

test('未対応の形式、欠損、重複したUUIDを検出した場合は署名前に止める', () => {
  const invalid = (buf) => assert.throws(() => appLauncher(buf, 'jp.agentoffice.local'), /LC_UUID/);
  invalid(launcher().subarray(0, 79));
  for (const [offset, value] of [
    [0, 0xbebafeca],
    [12, 6],
    [20, 49],
    [32, 0x1b],
    [36, 0],
    [56, 0x2],
    [60, 16],
  ]) {
    const image = launcher();
    image.writeUInt32LE(value, offset);
    invalid(image);
  }
});
