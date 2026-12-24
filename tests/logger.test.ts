import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { createLogger } from "../src/logger.js";

function capture() {
  const lines: Array<Record<string, unknown>> = [];
  const destination = new Writable({
    write(chunk: Buffer, _encoding, done) {
      lines.push(JSON.parse(chunk.toString("utf8")) as Record<string, unknown>);
      done();
    },
  });
  return { lines, destination };
}

describe("createLogger", () => {
  it("writes JSON lines with the service name and an ISO time", () => {
    const { lines, destination } = capture();
    createLogger("info", destination).info({ marketId: "m-1" }, "hello");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ service: "market-maker", msg: "hello", marketId: "m-1" });
    expect(lines[0]?.["time"]).toMatch(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/);
  });

  it("redacts credentials wherever they appear", () => {
    const { lines, destination } = capture();
    createLogger("info", destination).info(
      { req: { headers: { authorization: "Bearer abc", cookie: "sid=1" } }, clientSecret: "s3cret", call: { accessToken: "tok", authorization: "Bearer x" } },
      "request",
    );
    const text = JSON.stringify(lines[0]);
    for (const secret of ["Bearer abc", "sid=1", "s3cret", "tok", "Bearer x"]) expect(text).not.toContain(secret);
    expect(text).toContain("[redacted]");
  });

  it("leaves out the raw bytes of a request that could not be parsed", () => {
    const { lines, destination } = capture();
    const error = Object.assign(new Error("Parse Error"), { code: "HPE_INVALID_METHOD", rawPacket: Buffer.from("Authorization: Bearer abc") });

    createLogger("info", destination).info({ err: error }, "client error");

    expect(lines[0]?.["err"]).toMatchObject({ message: "Parse Error", code: "HPE_INVALID_METHOD" });
    expect(lines[0]?.["err"]).not.toHaveProperty("rawPacket");
  });

  it("drops lines below the level", () => {
    const { lines, destination } = capture();
    const logger = createLogger("warn", destination);
    logger.info("quiet");
    logger.warn("loud");
    expect(lines.map((line) => line["msg"])).toEqual(["loud"]);
  });
});
