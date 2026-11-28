import { createHmac } from "node:crypto";
import { describe, expect, it } from "../helpers/test-api";
import { InitDataError, validateInitData } from "../../src/server/telegram/init-data";

const TOKEN = "123456:TEST-TOKEN-not-a-real-one";
const NOW = new Date("2026-12-01T12:00:00Z");
const nowSeconds = Math.floor(NOW.getTime() / 1000);

/** Builds initData the way Telegram does, independently of the code under test. */
function sign(fields: Record<string, string>, token = TOKEN): string {
  const check = Object.entries(fields)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
  const secret = createHmac("sha256", "WebAppData").update(token).digest();
  const hash = createHmac("sha256", secret).update(check).digest("hex");
  return new URLSearchParams({ ...fields, hash }).toString();
}

const user = JSON.stringify({ id: 5_000_000_001, first_name: "Олена", username: "olena", language_code: "uk" });
const fresh = () => ({ auth_date: String(nowSeconds - 60), query_id: "AAH123", user });
const check = (data: string, maxAgeSeconds = 3600) => validateInitData(data, TOKEN, { maxAgeSeconds, now: NOW });
const codeOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e instanceof InitDataError ? e.code : `other:${e}`;
  }
  return "no error";
};

describe("validateInitData", () => {
  it("accepts correctly signed data and returns the user, including ids above 32 bits", () => {
    const result = check(sign(fresh()));
    expect(result.user.id).toBe(5_000_000_001);
    expect(result.user.first_name).toBe("Олена");
    expect(result.queryId).toBe("AAH123");
  });

  it("rejects data signed with another bot token", () => {
    expect(codeOf(() => check(sign(fresh(), "999999:OTHER-TOKEN-not-real")))).toBe("BAD_HASH");
  });

  it("rejects a tampered user id (the classic spoofing attempt)", () => {
    const signed = sign(fresh());
    const forged = signed.replace(encodeURIComponent("5000000001"), encodeURIComponent("1"));
    expect(forged).not.toBe(signed);
    expect(codeOf(() => check(forged))).toBe("BAD_HASH");
  });

  it("rejects an added field and a removed field", () => {
    expect(codeOf(() => check(sign(fresh()) + "&is_admin=true"))).toBe("BAD_HASH");
    const withoutQuery = sign(fresh()).replace(/&?query_id=[^&]*/, "");
    expect(codeOf(() => check(withoutQuery))).toBe("BAD_HASH");
  });

  it("rejects a missing or malformed hash", () => {
    expect(codeOf(() => check("auth_date=1&user=%7B%7D"))).toBe("MISSING_HASH");
    expect(codeOf(() => check(`auth_date=1&hash=zz`))).toBe("MISSING_HASH");
  });

  it("rejects expired data and data from the future", () => {
    const old = sign({ ...fresh(), auth_date: String(nowSeconds - 7200) });
    expect(codeOf(() => check(old, 3600))).toBe("EXPIRED");
    const future = sign({ ...fresh(), auth_date: String(nowSeconds + 3600) });
    expect(codeOf(() => check(future))).toBe("FROM_FUTURE");
  });

  it("rejects signed data without a usable user", () => {
    expect(codeOf(() => check(sign({ auth_date: String(nowSeconds) })))).toBe("MISSING_USER");
    expect(codeOf(() => check(sign({ auth_date: String(nowSeconds), user: "not json" })))).toBe("BAD_USER");
    expect(codeOf(() => check(sign({ auth_date: String(nowSeconds), user: JSON.stringify({ id: "x" }) })))).toBe("BAD_USER");
  });
});
