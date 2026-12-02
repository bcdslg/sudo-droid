// Renders media/icon.png (256x256) with a signed-distance rasteriser; no image dependencies.
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';

const N = 256;
const px = Buffer.alloc(N * N * 4);

const sdRoundRect = (x, y, cx, cy, hw, hh, r) => {
  const qx = Math.abs(x - cx) - hw + r;
  const qy = Math.abs(y - cy) - hh + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
};
const cover = (d) => Math.min(1, Math.max(0, 0.5 - d));
const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);

for (let y = 0; y < N; y++) {
  for (let x = 0; x < N; x++) {
    let c = [0, 0, 0];
    let a = cover(sdRoundRect(x + 0.5, y + 0.5, N / 2, N / 2, N / 2, N / 2, 56));
    const t = (x + y) / (2 * N);
    c = mix([255, 122, 24], [214, 40, 40], t);
    // Head
    const head = cover(sdRoundRect(x + 0.5, y + 0.5, N / 2, 138, 76, 58, 28));
    c = mix(c, [255, 255, 255], head);
    // Antenna
    const stem = cover(sdRoundRect(x + 0.5, y + 0.5, N / 2, 62, 5, 18, 3));
    const ball = cover(Math.hypot(x + 0.5 - N / 2, y + 0.5 - 44) - 11);
    c = mix(c, [255, 255, 255], Math.max(stem, ball));
    // Eyes
    const eyeL = cover(Math.hypot(x + 0.5 - 98, y + 0.5 - 134) - 13);
    const eyeR = cover(Math.hypot(x + 0.5 - 158, y + 0.5 - 134) - 13);
    c = mix(c, [40, 28, 36], Math.max(eyeL, eyeR));
    // Prompt caret under the eyes
    const smile = cover(sdRoundRect(x + 0.5, y + 0.5, N / 2, 166, 22, 5, 5));
    c = mix(c, [40, 28, 36], smile);
    const i = (y * N + x) * 4;
    px[i] = c[0]; px[i + 1] = c[1]; px[i + 2] = c[2]; px[i + 3] = Math.round(a * 255);
  }
}

const raw = Buffer.alloc((N * 4 + 1) * N);
for (let y = 0; y < N; y++) {
  raw[y * (N * 4 + 1)] = 0;
  px.copy(raw, y * (N * 4 + 1) + 1, y * N * 4, (y + 1) * N * 4);
}
const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const sum = Buffer.alloc(4);
  sum.writeUInt32BE(crc(body));
  return Buffer.concat([len, body, sum]);
};
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(N, 0);
ihdr.writeUInt32BE(N, 4);
ihdr[8] = 8;
ihdr[9] = 6;
const png = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  chunk('IHDR', ihdr),
  chunk('IDAT', deflateSync(raw, { level: 9 })),
  chunk('IEND', Buffer.alloc(0)),
]);
mkdirSync('media', { recursive: true });
writeFileSync('media/icon.png', png);
console.log('media/icon.png', png.length, 'bytes');
