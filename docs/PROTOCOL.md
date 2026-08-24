# QRtransfer protocol (version 1)

Everything is deterministic across JS engines: integer-only PRNG, a frozen degree table
(no floating-point `Math.log`), explicit big-endian packing.

## Frame

Binary layout, then Base45 (RFC 9285), then a QR symbol in **alphanumeric mode**
(Base45's alphabet is exactly the QR alphanumeric charset; ~3% real overhead vs ~33%
for base64 in byte mode).

| offset | size | field |
|---|---|---|
| 0 | 2 | magic `0x51 0x42` ("QB") |
| 2 | 1 | protocol version = 1 |
| 3 | 1 | flags (bit0 = calibration frame) |
| 4 | 2 | session id (random per transfer) |
| 6 | 2 | `k` — total source blocks |
| 8 | 2 | `blockLen` — payload bytes per frame |
| 10 | 4 | `containerLen` — real container bytes before padding |
| 14 | 4 | `seq` — frame number, doubles as PRNG seed |
| 18 | 4 | CRC32 of the whole frame with this field zeroed |
| 22 | `blockLen` | payload |

A receiver keys its decoding state on `(session, k, blockLen)`; any change resets it.

## Fountain coding

- Container is split into `k` blocks of `blockLen` bytes (last block zero-padded).
- **Systematic phase:** frame `seq < k` carries block `seq` verbatim. A loss-free
  capture therefore needs exactly `k` frames.
- **Mixture phase:** for `seq >= k`, seed a mulberry32 PRNG with
  `mix(session, seq)` (integer hash, `Math.imul`-based). Draw a degree `d` from the
  frozen table below, then `d` distinct block indices via `rng() % k`
  (partial Fisher–Yates when `d > k/2`). The frame payload is the XOR of those blocks.
- Decoding is standard peeling: every frame is an equation; degree-1 equations solve a
  block; solved blocks substitute into pending equations and cascade.

Frozen degree table (cumulative u32 thresholds over the full 2³² range):

| degree | 1 | 2 | 3 | 4 | 5 | 7 | 9 | 19 | 59 | 179 |
|---|---|---|---|---|---|---|---|---|---|---|
| weight | .05 | .50 | .17 | .08 | .05 | .05 | .04 | .03 | .02 | .01 |

Degrees are clamped to `k`. Measured mixture-only overhead ≈ 1.24× at k≈200
(see `test/codec.test.mjs`); with the systematic phase, a clean capture is 1.0×.

## Container

```
[u16 metaLen][meta JSON (utf8)][file bytes, gzipped if meta.z]
```

`meta = { n: filename, t: mime, s: original size, h: sha256 hex, z: 1 if gzipped }`.
`h` and `z` are optional. The sender gzips only when it shrinks the payload ≥3%.

## Calibration frames

Flag bit0 set, `k = 1`, `containerLen = 0`, payload = deterministic pseudo-random bytes
of the density being probed. The sender cycles a set of densities for ~2.5 s each; the
receiver never feeds these to the fountain decoder — it tallies per-`blockLen` capture
rate (via `seq` gaps) and decoded byte rate, and recommends the best density.

## Limits

`k ≤ 65535`, so max file ≈ `blockLen × 65535` (~52 MB at the default 800 B;
~106 MB at 1700 B) — before gzip.
