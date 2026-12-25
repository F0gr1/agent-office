import { createHash } from 'node:crypto';

// macOS uses the executable's build UUID for local network privacy (TN3178/3179).
// Only change the staged, single-architecture Electron launcher, before signing.
export function appLauncher(image, bundleId) {
  const out = Buffer.from(image);
  const header = 32;
  const invalid = () => {
    throw new Error('Electronの64ビット実行ファイルのLC_UUIDを確認できません。');
  };
  if (out.length < header || out.readUInt32LE(0) !== 0xfeedfacf || out.readUInt32LE(12) !== 2)
    invalid();
  const count = out.readUInt32LE(16);
  const end = header + out.readUInt32LE(20);
  if (end > out.length) invalid();
  let offset = header;
  let uuid;
  for (let i = 0; i < count; i++) {
    if (offset + 8 > end) invalid();
    const size = out.readUInt32LE(offset + 4);
    if (size < 8 || size % 8 !== 0 || offset + size > end) invalid();
    if (out.readUInt32LE(offset) === 0x1b) {
      if (uuid || size !== 24) invalid();
      uuid = out.subarray(offset + 8, offset + size);
    }
    offset += size;
  }
  if (!uuid || offset !== end) invalid();
  // A deterministic UUIDv8 per bundle and upstream Electron build.
  createHash('sha256').update(bundleId).update(uuid).digest().copy(uuid, 0, 0, 16);
  uuid[6] = (uuid[6] & 0x0f) | 0x80;
  uuid[8] = (uuid[8] & 0x3f) | 0x80;
  return out;
}
