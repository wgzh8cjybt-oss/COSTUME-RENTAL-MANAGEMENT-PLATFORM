// Downloads the background-removal model (D-002) and checks it by SHA-256. Only Node built-ins, so the
// Dockerfile runs it before `npm ci` (its own cached layer). Locally: `npm run model:fetch`.
// Destination: BG_REMOVAL_MODEL_PATH, or ./models/birefnet-general-lite.onnx (git-ignored).
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

const MODEL = {
  file: "birefnet-general-lite.onnx",
  // BiRefNet-general-lite as published by rembg (MIT): the same file the owner's photos were compared with.
  url: "https://github.com/danielgatis/rembg/releases/download/v0.0.0/BiRefNet-general-bb_swin_v1_tiny-epoch_232.onnx",
  sha256: "5600024376f572a557870a5eb0afb1e5961636bef4e1e22132025467d0f03333",
  bytes: 224005088,
};

const dest = process.env.BG_REMOVAL_MODEL_PATH?.trim() || path.join(process.cwd(), "models", MODEL.file);
const log = (text) => console.log(`[model] ${text}`);

async function fileSha256(file) {
  const hash = createHash("sha256");
  await pipeline(createReadStream(file), hash);
  return hash.digest("hex");
}

async function download(tmp) {
  const res = await fetch(MODEL.url, { redirect: "follow" });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
  const hash = createHash("sha256");
  let size = 0;
  const counter = new Transform({
    transform(chunk, _encoding, done) {
      hash.update(chunk);
      size += chunk.length;
      done(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(res.body), counter, createWriteStream(tmp));
  return { size, sha256: hash.digest("hex") };
}

if (existsSync(dest) && statSync(dest).size === MODEL.bytes && (await fileSha256(dest)) === MODEL.sha256) {
  log(`${dest} is already in place`);
  process.exit(0);
}

mkdirSync(path.dirname(dest), { recursive: true });
const tmp = `${dest}.download`;
for (let attempt = 1; ; attempt++) {
  try {
    log(`downloading ${MODEL.url} (attempt ${attempt})`);
    const got = await download(tmp);
    if (got.size !== MODEL.bytes || got.sha256 !== MODEL.sha256) {
      throw new Error(`checksum mismatch: ${got.size} bytes, sha256 ${got.sha256}`);
    }
    renameSync(tmp, dest);
    log(`saved ${dest} (${got.size} bytes, sha256 ok)`);
    break;
  } catch (error) {
    rmSync(tmp, { force: true });
    if (attempt >= 3) {
      console.error(`[model] failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
    await new Promise((r) => setTimeout(r, attempt * 5000));
  }
}
