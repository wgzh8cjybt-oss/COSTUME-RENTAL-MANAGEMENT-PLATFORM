import "dotenv/config";

// Integration tests always run against the dedicated test database.
if (!process.env.DATABASE_URL_TEST) throw new Error("DATABASE_URL_TEST is not set (see .env.example)");
process.env.DATABASE_URL = process.env.DATABASE_URL_TEST;

// Background removal (D-002) is off unless a test turns it on: a downloaded model in ./models must not
// change what other tests see. The real model is used only by the test that asks for it explicitly.
process.env.BG_REMOVAL_REAL_MODEL_PATH ??= process.env.BG_REMOVAL_MODEL_PATH ?? "";
process.env.BG_REMOVAL_MODEL_PATH = "/nonexistent/birefnet-general-lite.onnx";
