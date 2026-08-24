# QRtransfer

Move files between a screen and a camera. No network, no cables, no accounts, no server —
the animated QR stream is the wire.

- **Send:** [`send.html`](send.html) — a single self-contained HTML file (~87 KB, zero
  dependencies). Drop a file on it and it plays the file as a stream of QR codes. Works
  from disk, from any static host, on desktop or phone.
- **Receive:** [`receive/`](receive/) — an installable PWA. Point the phone camera at the
  sender until the progress bar fills. Works offline after the first visit.

Live: **https://odcpw.github.io/QRtransfer/**

## How it works

The file (gzipped when that helps, plus filename/MIME/SHA-256 metadata) is cut into `k`
blocks. Each QR frame carries either one block (first pass is systematic) or an XOR of
several blocks chosen pseudo-randomly from the frame's sequence number — a
[Luby Transform](https://en.wikipedia.org/wiki/Luby_transform_code) fountain code. The
receiver reconstructs the file from *any* sufficient subset of frames (~5–25% more than
`k`), so missed frames cost only time, never correctness. Integrity is verified per frame
(CRC32) and end to end (SHA-256).

Frame payloads travel as Base45 (RFC 9285) in QR alphanumeric mode — the densest encoding
that survives every scanner stack, including Android's native `BarcodeDetector`, which
mangles raw bytes.

Details: [`docs/PROTOCOL.md`](docs/PROTOCOL.md).

## Tuning

Two sliders on the sender:

- **Density** (bytes per QR, 200–1700): how much each frame carries. Higher = faster but
  harder to scan. The reliable zone depends on your screen, camera, distance and light.
- **Speed** (5–30 fps) and **Tiles** (1/2/4 QR codes at once): total symbol rate.
  Thanks to the fountain code, overshooting just wastes frames — it never corrupts.

Don't guess: press **Calibrate densities** on the sender. It streams labeled test frames
at six densities; the receiver ranks them live and tells you the best setting.

Rough expectations: mid-range phone + laptop screen ≈ 10–50 KB/s. Recent flagships with
high density + 4 tiles have pushed similar designs past 100 KB/s.

## Development

```
./build.sh            # assemble send.html from src/ + lib/ + vendor/, run codec tests
node test/codec.test.mjs
# browser end-to-end (QR pixels -> jsQR -> decoder): serve the repo, open test/loopback.html
```

No build tooling, no packages. `lib/codec.js` is the shared protocol implementation
(Base45, CRC32, deterministic PRNG, LT encoder/peeling decoder, frame/container formats).

## Prior art

This is a small, dependency-free take on ideas proven elsewhere:
[divan/txqr](https://github.com/divan/txqr) and its
[fountain-code write-up](https://divan.dev/posts/fountaincodes/),
[qifi-dev/qrs](https://github.com/qifi-dev/qrs),
[Decimen](https://github.com/bashalarmistalt/decimen-optical-transfer),
[RaptorQR](https://github.com/infrost/RaptorQR),
[libcimbar](https://github.com/sz3/libcimbar).

## License

MIT. Vendored: [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator)
(MIT, with a small documented patch to allow pinning the mask pattern) and
[jsQR](https://github.com/cozmo/jsQR) (Apache-2.0), used as the non-Android fallback
decoder and in tests.
