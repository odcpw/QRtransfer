// Protocol-level tests: node test/codec.test.mjs
import { createRequire } from 'node:module';
import { webcrypto } from 'node:crypto';
const require = createRequire(import.meta.url);
const QRB = require('../lib/codec.js');

let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log(`  ok  ${name}`);
  else {
    failures++;
    console.error(`FAIL  ${name}${detail ? ' — ' + detail : ''}`);
  }
}

function randBytes(n, seed) {
  const rng = QRB.mulberry32(seed);
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = rng() & 0xff;
  return out;
}

// ---- base45 ----
{
  const enc = QRB.base45Encode(new Uint8Array([0x41, 0x42]));
  check('base45 RFC vector "AB" -> "BB8"', enc === 'BB8', enc);
  const enc2 = QRB.base45Encode(new TextEncoder().encode('Hello!!'));
  check('base45 RFC vector "Hello!!" -> "%69 VD92EX0"', enc2 === '%69 VD92EX0', enc2);
  for (const len of [0, 1, 2, 3, 100, 1001]) {
    const data = randBytes(len, 42 + len);
    const round = QRB.base45Decode(QRB.base45Encode(data));
    check(`base45 round-trip len=${len}`, round && Buffer.compare(Buffer.from(round), Buffer.from(data)) === 0);
  }
  check('base45 rejects bad char', QRB.base45Decode('ab~') === null || QRB.base45Decode('~AA') === null);
  check('base45 rejects len%3==1', QRB.base45Decode('AAAA') === null);
}

// ---- crc32 ----
{
  const v = QRB.crc32(new TextEncoder().encode('123456789'));
  check('crc32 known vector', v === 0xcbf43926, v.toString(16));
}

// ---- determinism ----
{
  const a = QRB.frameIndices(1234, 5000, 400);
  const b = QRB.frameIndices(1234, 5000, 400);
  check('frameIndices deterministic', JSON.stringify(a) === JSON.stringify(b));
  check('frameIndices distinct', new Set(a).size === a.length);
  check('systematic phase', QRB.frameIndices(1234, 7, 400).length === 1 && QRB.frameIndices(1234, 7, 400)[0] === 7);
  // Degree distribution sanity over many draws
  const counts = {};
  for (let seq = 60000; seq < 80000; seq++) {
    const d = QRB.frameIndices(99, seq, 60000).length;
    counts[d] = (counts[d] || 0) + 1;
  }
  const p2 = counts[2] / 20000;
  check('degree-2 weight ~0.50', p2 > 0.45 && p2 < 0.55, `p2=${p2}`);
  check('degree-1 present', (counts[1] || 0) > 500, JSON.stringify(counts));
}

// ---- frame pack/unpack ----
{
  const payload = randBytes(800, 7);
  const frame = QRB.packFrame({ session: 0xbeef, k: 123, containerLen: 98304, seq: 456, flags: 0, payload });
  const parsed = QRB.unpackFrame(frame);
  check('frame parses', !!parsed);
  check('frame fields', parsed.session === 0xbeef && parsed.k === 123 && parsed.containerLen === 98304 && parsed.seq === 456 && parsed.blockLen === 800);
  check('frame payload', Buffer.compare(Buffer.from(parsed.payload), Buffer.from(payload)) === 0);
  const corrupt = new Uint8Array(frame);
  corrupt[30] ^= 0xff;
  check('corrupt frame rejected', QRB.unpackFrame(corrupt) === null);
  const b45 = QRB.base45Encode(frame);
  check('frame survives base45', !!QRB.unpackFrame(QRB.base45Decode(b45)));
}

// ---- container ----
{
  const data = randBytes(5000, 3);
  const meta = { n: 'tëst 文件.bin', t: 'application/octet-stream', s: 5000, h: 'abc' };
  const c = QRB.packContainer(meta, data);
  const parsed = QRB.parseContainer(c);
  check('container meta round-trip', parsed.meta.n === meta.n && parsed.meta.s === 5000);
  check('container data round-trip', Buffer.compare(Buffer.from(parsed.data), Buffer.from(data)) === 0);
}

// ---- fountain end-to-end with loss ----
function fountainTrial({ size, blockLen, loss, seed, dropSystematic }) {
  const container = randBytes(size, seed);
  const enc = new QRB.FountainEncoder(container, blockLen, 0xa1b2 ^ seed);
  const dec = new QRB.FountainDecoder();
  const rng = QRB.mulberry32(seed * 31 + 1);
  let sent = 0;
  for (let seq = 0; seq < enc.k * 30 + 200; seq++) {
    sent++;
    if (dropSystematic && seq < enc.k) continue;
    if (rng() / 4294967296 < loss) continue;
    const status = dec.addFrame(QRB.unpackFrame(enc.frame(seq)));
    if (status === 'done') {
      const out = dec.getContainer();
      return {
        ok: Buffer.compare(Buffer.from(out), Buffer.from(container)) === 0,
        sent,
        k: enc.k,
        received: dec.framesOk
      };
    }
  }
  return { ok: false, sent, k: enc.k, received: dec.framesOk };
}

{
  const cases = [
    { size: 100_000, blockLen: 800, loss: 0.0, seed: 11 },
    { size: 100_000, blockLen: 800, loss: 0.35, seed: 12 },
    { size: 100_000, blockLen: 800, loss: 0.35, seed: 13, dropSystematic: true },
    { size: 1_000_000, blockLen: 1400, loss: 0.2, seed: 14 },
    { size: 500, blockLen: 800, loss: 0.3, seed: 15 }, // single block
    { size: 3000, blockLen: 300, loss: 0.5, seed: 16 }, // tiny blocks, heavy loss
  ];
  for (const c of cases) {
    const r = fountainTrial(c);
    const overhead = r.received / r.k;
    check(
      `fountain ${c.size}B blk=${c.blockLen} loss=${c.loss}${c.dropSystematic ? ' noSys' : ''} (k=${r.k}, rx=${r.received}, ovh=${overhead.toFixed(2)}x)`,
      r.ok
    );
    if (c.loss === 0 && !c.dropSystematic) {
      check('  zero-loss needs exactly k frames (systematic)', r.received === r.k, `rx=${r.received} k=${r.k}`);
    }
  }
}

// ---- overhead statistics: how many extra frames beyond k? ----
{
  let totalOvh = 0;
  const trials = 10;
  for (let t = 0; t < trials; t++) {
    const r = fountainTrial({ size: 200_000, blockLen: 1000, loss: 0.3, seed: 100 + t, dropSystematic: true });
    check(`overhead trial ${t} decodes`, r.ok);
    totalOvh += r.received / r.k;
  }
  const avg = totalOvh / trials;
  console.log(`  avg mixture-only overhead: ${avg.toFixed(3)}x (target < 1.35)`);
  check('mixture-only overhead acceptable', avg < 1.35, avg.toFixed(3));
}

// ---- sha256 via webcrypto (same call the apps use) ----
{
  const digest = Buffer.from(await webcrypto.subtle.digest('SHA-256', new Uint8Array(0))).toString('hex');
  check('webcrypto sha256 empty vector', digest === 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
}

console.log(failures === 0 ? '\nALL TESTS PASSED' : `\n${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
