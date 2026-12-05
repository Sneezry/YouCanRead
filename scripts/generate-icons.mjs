import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const outDir = path.resolve(import.meta.dirname, "../public/icons");
fs.mkdirSync(outDir, { recursive: true });

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    chunk("IHDR", ihdr),
    chunk("IDAT", compressed),
    chunk("IEND", Buffer.alloc(0))
  ]);
}

function distSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  const t = lenSq === 0 ? 0 : Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function renderIcon(size) {
  const buf = Buffer.alloc(size * size * 4);
  const samples = 4; // 4x4 supersampling for crisp edges
  const invSamples = 1 / (samples * samples);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let rAcc = 0;
      let gAcc = 0;
      let bAcc = 0;
      let aAcc = 0;

      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const u = (x + (sx + 0.5) / samples) / size;
          const v = (y + (sy + 0.5) / samples) / size;

          // Rounded square mask
          const pad = 0.06;
          const rad = 0.24;
          const cx = Math.max(pad + rad, Math.min(1 - pad - rad, u));
          const cy = Math.max(pad + rad, Math.min(1 - pad - rad, v));
          const dRect = Math.hypot(u - cx, v - cy);
          if (dRect > rad) continue;

          // Deep indigo-to-cyan gradient background
          const t = Math.max(0, Math.min(1, u * 0.55 + v * 0.65));
          let r = 29 + (14 - 29) * t;
          let g = 78 + (165 - 78) * t;
          let b = 216 + (233 - 216) * t;

          // Open book / page fold silhouette + sleek "Y" / translation spark glyph in crisp white
          const stroke = 0.065;
          // Left page arc/outline + right page outline forming an open book
          const dLeftTop = distSegment(u, v, 0.22, 0.34, 0.48, 0.42);
          const dLeftBot = distSegment(u, v, 0.22, 0.68, 0.48, 0.74);
          const dLeftEdge = distSegment(u, v, 0.22, 0.34, 0.22, 0.68);
          const dRightTop = distSegment(u, v, 0.78, 0.34, 0.52, 0.42);
          const dRightBot = distSegment(u, v, 0.78, 0.68, 0.52, 0.74);
          const dRightEdge = distSegment(u, v, 0.78, 0.34, 0.78, 0.68);
          const dSpine = distSegment(u, v, 0.5, 0.42, 0.5, 0.74);

          // Text lines on pages
          const dLine1 = distSegment(u, v, 0.29, 0.47, 0.43, 0.51);
          const dLine2 = distSegment(u, v, 0.29, 0.57, 0.43, 0.61);
          const dLine3 = distSegment(u, v, 0.57, 0.51, 0.71, 0.47);
          const dLine4 = distSegment(u, v, 0.57, 0.61, 0.71, 0.57);

          // Small AI sparkle diamond above the spine
          const spark = Math.abs(u - 0.5) + Math.abs(v - 0.23);

          const bookDist = Math.min(dLeftTop, dLeftBot, dLeftEdge, dRightTop, dRightBot, dRightEdge, dSpine);
          const lineDist = Math.min(dLine1, dLine2, dLine3, dLine4);

          if (bookDist < stroke * 0.55 || lineDist < stroke * 0.42 || spark < 0.075) {
            r = 255;
            g = 255;
            b = 255;
          }

          rAcc += r;
          gAcc += g;
          bAcc += b;
          aAcc += 255;
        }
      }

      const idx = (y * size + x) * 4;
      if (aAcc > 0) {
        buf[idx] = Math.round(rAcc / (aAcc / 255));
        buf[idx + 1] = Math.round(gAcc / (aAcc / 255));
        buf[idx + 2] = Math.round(bAcc / (aAcc / 255));
        buf[idx + 3] = Math.round(aAcc * invSamples);
      }
    }
  }

  return encodePng(size, size, buf);
}

for (const size of [16, 32, 48, 128]) {
  const png = renderIcon(size);
  fs.writeFileSync(path.join(outDir, `icon-${size}.png`), png);
}

console.log("Generated icons in public/icons/");
