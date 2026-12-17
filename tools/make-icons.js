// Generates the PWA icons (pure Node, no dependencies). Run: node tools/make-icons.js
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const table = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(buf) { let c = 0xffffffff; for (const b of buf) c = table[(c ^ b) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(size, sample) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  const SS = 3;
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0;
      for (let sy = 0; sy < SS; sy++) for (let sx = 0; sx < SS; sx++) {
        const c = sample((x + (sx + 0.5) / SS) / size, (y + (sy + 0.5) / SS) / size);
        r += c[0]; g += c[1]; b += c[2];
      }
      const o = y * (size * 4 + 1) + 1 + x * 4;
      raw[o] = Math.round(r / (SS * SS)); raw[o + 1] = Math.round(g / (SS * SS)); raw[o + 2] = Math.round(b / (SS * SS)); raw[o + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6;
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}
const BG = [15, 61, 46], GOLD = [245, 183, 0], DARK = [16, 36, 28], SEAM = [255, 248, 225];

function ballSample(radius) {
  return (x, y) => {
    const dx = x - 0.5, dy = y - 0.5;
    if (dx * dx + dy * dy > radius * radius) return BG;
    // curved seam + stitches
    const curve = 0.5 + Math.sin((y - 0.5) * 10) * 0.035;
    if (Math.abs(x - curve) < 0.016 && Math.abs(dy) < radius * 0.94) return SEAM;
    const stitch = Math.abs(((y * 16) % 1) - 0.5) < 0.14 && Math.abs(x - curve) < 0.07 && Math.abs(dy) < radius * 0.8;
    if (stitch) return DARK;
    // subtle highlight
    const hl = Math.max(0, 1 - Math.hypot(dx + 0.1, dy + 0.12) / 0.22);
    return [Math.min(255, GOLD[0] + hl * 40), Math.min(255, GOLD[1] + hl * 35), GOLD[2] + hl * 60];
  };
}

const out = path.join(__dirname, '..', 'public', 'icons');
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, 'icon-192.png'), png(192, ballSample(0.30)));
fs.writeFileSync(path.join(out, 'icon-512.png'), png(512, ballSample(0.30)));
fs.writeFileSync(path.join(out, 'icon-maskable-512.png'), png(512, ballSample(0.25)));
fs.writeFileSync(path.join(out, 'apple-touch-icon.png'), png(180, ballSample(0.30)));
console.log('icons written to', out);
