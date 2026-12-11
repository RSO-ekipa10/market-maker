import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Text checks on the chart files: helm lint and kubeconform pass without any of this, so nothing else would notice a
// dropped digest or a loosened schema.

const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

interface Schema {
  properties: {
    image: { additionalProperties: boolean; properties: { digest: { pattern: string } } };
    replicaCount: { const: number };
    env: { additionalProperties: boolean; properties: Record<string, unknown> };
  };
  required: string[];
}
const schema = JSON.parse(read("helm/values.schema.json")) as Schema;

describe("the image reference", () => {
  it("is pulled by digest when the pipeline passes image.digest, and by tag otherwise", () => {
    expect(read("helm/templates/deployment.yaml")).toContain(
      'image: "{{ .Values.image.repository }}:{{ .Values.image.tag }}{{ with .Values.image.digest }}@{{ . }}{{ end }}"',
    );
    expect(read("helm/values.yaml")).toMatch(/^ {2}digest: ""$/m);
  });

  it("accepts only an empty digest or sha256 with 64 hex digits", () => {
    const pattern = new RegExp(schema.properties.image.properties.digest.pattern);
    expect(pattern.test("")).toBe(true);
    expect(pattern.test(`sha256:${"a".repeat(64)}`)).toBe(true);
    for (const bad of ["sha256:abc", "latest", `sha256:${"A".repeat(64)}`, `sha256:${"a".repeat(65)}`]) expect(pattern.test(bad), bad).toBe(false);
  });
});

describe("the values schema", () => {
  it("fixes one replica", () => {
    expect(schema.properties.replicaCount.const).toBe(1);
  });

  it("refuses a key of env it does not list, so PORT and TRADING_URL have one source", () => {
    expect(schema.properties.env.additionalProperties).toBe(false);
    expect(Object.keys(schema.properties.env.properties)).not.toContain("PORT");
    expect(Object.keys(schema.properties.env.properties)).not.toContain("TRADING_URL");
  });

  it("requires the trading block that TRADING_URL is built from, and keeps the client secret out of env", () => {
    expect(schema.required).toContain("trading");
    expect(Object.keys(schema.properties.env.properties)).not.toContain("MARKET_MAKER_CLIENT_SECRET");
    expect(read("helm/templates/configmap.yaml")).toContain('TRADING_URL: {{ include "market-maker.tradingUrl" . | quote }}');
  });
});
