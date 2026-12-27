import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Ajv } from "ajv";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import { RUNTIME_KEYS, loadConfig } from "../src/config.js";
import { computeOffers } from "../src/domain/pricing.js";

// Text checks on the chart files: helm lint and kubeconform pass without any of this, so nothing else would notice a
// dropped digest or a loosened schema.

const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

interface Schema {
  properties: {
    image: { additionalProperties: boolean; properties: { digest: { pattern: string } } };
    replicaCount: { const: number };
    env: { additionalProperties: boolean; properties: Record<string, unknown> };
    podAnnotations: { propertyNames: { not: { pattern: string } } };
    runtime: { additionalProperties: boolean; properties: Record<string, { pattern?: string; enum?: string[] }> };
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
    expect(read("helm/templates/configmap.yaml")).toContain('"TRADING_URL" (include "market-maker.tradingUrl" .)');
  });
});

describe("the runtime file", () => {
  const values = parse(read("helm/values.yaml")) as { runtime: Record<string, string>; env: Record<string, string> };

  it("is a block that the schema requires and limits to the runtime keys of the bot", () => {
    expect(schema.required).toContain("runtime");
    expect(schema.properties.runtime.additionalProperties).toBe(false);
    expect(Object.keys(schema.properties.runtime.properties).sort()).toEqual([...RUNTIME_KEYS].sort());
    expect(Object.keys(values.runtime).sort()).toEqual([...RUNTIME_KEYS].sort());
    for (const file of ["values-dev.yaml", "values-prod.yaml"]) {
      const overrides = (parse(read(`helm/${file}`)) as { runtime?: Record<string, string> }).runtime ?? {};
      expect(RUNTIME_KEYS).toEqual(expect.arrayContaining(Object.keys(overrides)));
    }
  });

  it("holds values that the bot itself accepts at startup, and the schema refuses what the bot refuses", () => {
    expect(() => loadConfig({ NATS_URL: "nats://n:1", TRADING_URL: "http://t:1", KEYCLOAK_URL: "http://k:1", KEYCLOAK_REALM: "r", MARKET_MAKER_CLIENT_SECRET: "x", ...values.runtime })).not.toThrow(); // hooks:allow test value
    const { SPREAD_MICRO, LEVELS, RECHECK_INTERVAL_MS, QUOTING_ENABLED, LOG_LEVEL } = schema.properties.runtime.properties;
    const accepts = (rule: { pattern?: string }, value: string): boolean => new RegExp(rule.pattern ?? "").test(value);
    expect(["20000", "200000", "99999"].map((value) => accepts(SPREAD_MICRO!, value))).toEqual([true, true, true]);
    expect(["19999", "200001", "0.02", ""].map((value) => accepts(SPREAD_MICRO!, value))).toEqual([false, false, false, false]);
    expect(["1", "10"].every((value) => accepts(LEVELS!, value))).toBe(true);
    expect(["0", "11", "03"].some((value) => accepts(LEVELS!, value))).toBe(false);
    expect(["5000", "30000", "99999", "100000", "600000"].every((value) => accepts(RECHECK_INTERVAL_MS!, value))).toBe(true);
    expect(["4999", "600001", "0500", "1e4", ""].some((value) => accepts(RECHECK_INTERVAL_MS!, value))).toBe(false);
    expect(QUOTING_ENABLED!.enum).toEqual(["true", "false"]);
    expect(LOG_LEVEL!.enum).toContain("info");
  });

  it("quotes enough levels that an order of 100 credits fits a market of 1000 at 0.50", () => {
    const market = { holdings: { balanceMicro: 0, yesMicro: 1_000_000_000, noMicro: 1_000_000_000 }, fundingMicro: 1_000_000_000, startingPriceMicro: 500_000, maxOffersPerSide: 10 };
    for (const file of ["values.yaml", "values-prod.yaml"]) {
      const { SPREAD_MICRO, LEVELS } = (parse(read(`helm/${file}`)) as typeof values).runtime;
      const offers = computeOffers(market, { spreadMicro: Number(SPREAD_MICRO), levels: Number(LEVELS) });
      for (const side of ["YES", "NO"]) {
        const credits = offers.filter((offer) => offer.side === side).reduce((sum, offer) => sum + (offer.priceMicro / 1e6) * (offer.sharesMicro / 1e6), 0);
        expect(credits, `${file}, ${side}`).toBeGreaterThanOrEqual(100);
      }
    }
  });

  it("keeps RUNTIME_CONFIG_FILE out of env, because the chart renders it from the mount", () => {
    expect(Object.keys(schema.properties.env.properties)).not.toContain("RUNTIME_CONFIG_FILE");
    expect(Object.keys(values.env)).not.toContain("RUNTIME_CONFIG_FILE");
    expect(read("helm/templates/configmap.yaml")).toContain('"RUNTIME_CONFIG_FILE" (include "market-maker.runtimeFile" .)');
  });

  it("is mounted as a directory and left out of the checksum, so a change does not restart the Pod", () => {
    const deployment = read("helm/templates/deployment.yaml");
    const withoutComments = deployment.replace(/^\s*#.*$/gm, "");
    expect(deployment).toMatch(/name: runtime, mountPath: \{\{ include "market-maker.runtimeMount" \. \}\}/);
    expect(withoutComments).not.toContain("subPath");
    const sums = [...deployment.matchAll(/include \(print \$\.Template\.BasePath "([^"]+)"\)/g)].map((match) => match[1]);
    expect(sums).toEqual(["/configmap.yaml"]);
    expect(read("helm/templates/runtime-configmap.yaml")).toContain("runtime.env: |");
  });
});

// Without any one of these the chart still renders, and the secret is back in the environment or cannot be read.
describe("the Secret as files", () => {
  const deployment = read("helm/templates/deployment.yaml");

  it("is no part of the environment", () => {
    expect(deployment).not.toMatch(/secretRef|secretKeyRef/);
  });

  it("is the Secret that existingSecret names, mounted read-only where SECRETS_DIR says", () => {
    expect(deployment).toContain("- {name: app-secrets, secret: {secretName: {{ .Values.existingSecret }}, optional: true, defaultMode: 0400}}");
    expect(deployment).toContain("- {name: app-secrets, mountPath: /run/secrets/app, readOnly: true}");
    expect(deployment).toContain("- {name: SECRETS_DIR, value: /run/secrets/app}");
    expect(Object.keys(schema.properties.env.properties)).not.toContain("SECRETS_DIR");
  });

  it("gives the files, which are root's, to the group the bot runs as", () => {
    expect(deployment).toMatch(/"market-maker\.podSecurityContext" 1000 [^\n]*\n(\s*#[^\n]*\n)? {8}fsGroup: 1000$/m);
  });
});

// Without any one of these the chart still renders, and Prometheus silently scrapes nothing.
describe("the metrics port", () => {
  const values = parse(read("helm/values.yaml")) as { service: { port: number }; metrics: { port: number }; networkPolicy: { metrics: { namespace: string } } };
  const deployment = read("helm/templates/deployment.yaml");
  const configmap = read("helm/templates/configmap.yaml");

  it("is the bot's default, apart from the probes' port, and one value for the container, the annotations and the bot", () => {
    expect(values.metrics.port).toBe(loadConfig({ APP_ENV: "local" }).metricsPort);
    expect(values.service.port).not.toBe(values.metrics.port);
    expect(deployment).toContain("{name: metrics, containerPort: {{ .Values.metrics.port }}, protocol: TCP}");
    expect(deployment).toMatch(/prometheus\.io\/scrape: "true"\s+prometheus\.io\/port: \{\{ quote \.Values\.metrics\.port \}\}\s+prometheus\.io\/path: \/metrics\s/);
    expect(configmap).toContain('"METRICS_PORT" (toString .Values.metrics.port)');
  });

  it("cannot be set a second time or to the probes' port", () => {
    expect(configmap).toMatch(/if eq \(int \.Values\.metrics\.port\) \(int \.Values\.service\.port\) \}\}\s+\{\{- fail /);
    expect(Object.keys(schema.properties.env.properties)).not.toContain("METRICS_PORT");
    expect(new RegExp(schema.properties.podAnnotations.propertyNames.not.pattern).test("prometheus.io/port")).toBe(true);
  });

  it("is open in the network policy to the namespace monitoring, and stays out of the Service", () => {
    expect(values.networkPolicy.metrics.namespace).toBe("monitoring");
    expect(read("helm/templates/networkpolicy.yaml")).toMatch(
      /- from:\s+- namespaceSelector:\s+matchLabels:\s+kubernetes\.io\/metadata\.name: \{\{ quote \.Values\.networkPolicy\.metrics\.namespace \}\}\s+ports:\s+- \{port: metrics, protocol: TCP\}/,
    );
    expect(read("helm/templates/service.yaml")).not.toContain("metrics");
  });
});

// Without any one of these the chart still renders, and the traces go nowhere without a word.
describe("the address of the traces", () => {
  const values = parse(read("helm/values.yaml")) as { tracing: { endpoint: string }; networkPolicy: { egress: { traces: { namespaceLabels: object; port: number } } } };
  const policy = read("helm/templates/networkpolicy.yaml");
  const validate = new Ajv({ strict: false, validateSchema: false }).compile(schema);

  it("is empty by default, and becomes OTEL_EXPORTER_OTLP_ENDPOINT only when it is not", () => {
    expect(values.tracing).toEqual({ endpoint: "" });
    expect(read("helm/templates/configmap.yaml")).toContain('{{- with .Values.tracing.endpoint }}{{- $_ := set $own "OTEL_EXPORTER_OTLP_ENDPOINT" . }}{{- end }}');
  });

  it("is an http or https URL without credentials, which the ConfigMap would show, and never set through env", () => {
    const accepts = (endpoint: string) => validate({ ...values, tracing: { endpoint } });
    for (const url of ["", "http://tempo.monitoring:4318", "https://traces.example/otlp"]) expect(accepts(url), url).toBe(true);
    for (const url of ["tempo:4318", "grpc://tempo:4317", "https://user:password@traces.example", "http://tempo:4318 "]) expect(accepts(url), url).toBe(false);
    for (const key of ["OTEL_EXPORTER_OTLP_ENDPOINT", "SERVICE_VERSION"]) expect(Object.keys(schema.properties.env.properties)).not.toContain(key);
  });

  it("opens the way to the namespace monitoring on 4318, and only when it is set", () => {
    expect(values.networkPolicy.egress.traces).toEqual({ namespaceLabels: { "kubernetes.io/metadata.name": "monitoring" }, port: 4318 });
    expect(policy).toMatch(
      /^ {4}\{\{- if \.Values\.tracing\.endpoint \}\}\n {4}- to:\n {8}- namespaceSelector: \{matchLabels: \{\{ toJson \$egress\.traces\.namespaceLabels \}\}\}\n {6}ports:\n {8}- \{port: \{\{ \$egress\.traces\.port \}\}, protocol: TCP\}\n {4}\{\{- end \}\}$/m,
    );
    expect(policy.split("$egress.traces.namespaceLabels")).toHaveLength(2);
  });

  it("does not render with a rule for another port than the one it dials", () => {
    expect(policy).toContain(
      [
        '{{- $dialled := regexFind ":[0-9]+$" (urlParse .).host | trimPrefix ":" | default (hasPrefix "https:" . | ternary "443" "80") }}',
        "{{- if ne $dialled (toString $egress.traces.port) }}",
        "{{- fail ",
      ].join("\n"),
    );
  });

  // The rendered chart, where helm is installed.
  describe.skipIf(spawnSync("helm", ["version"]).status !== 0)("rendered with the prod values", () => {
    const render = (endpoint: string, port = 4318) => {
      const chart = fileURLToPath(new URL("../helm", import.meta.url));
      const settings = ["--set", `tracing.endpoint=${endpoint}`, "--set", `networkPolicy.egress.traces.port=${port}`];
      return spawnSync("helm", ["template", "market-maker", chart, "-f", `${chart}/values-prod.yaml`, ...settings], { encoding: "utf8" });
    };
    const monitoring = '- namespaceSelector: {matchLabels: {"kubernetes.io/metadata.name":"monitoring"}}';

    it("has neither the address nor the rule without an endpoint", () => {
      const { status, stdout } = render("");
      expect(status).toBe(0);
      expect(stdout).toContain("kind: NetworkPolicy");
      expect(stdout).not.toContain("OTEL_EXPORTER_OTLP_ENDPOINT");
      expect(stdout).not.toContain(monitoring);
    });

    it.each([
      ["http://tempo.monitoring:4318", 4318],
      ["https://tempo.example:4318/otlp", 4318],
      ["http://tempo.example", 80],
      ["https://tempo.example/otlp", 443],
    ])("sends to %s with a rule for port %s and refuses one for another port", (endpoint, port) => {
      const { status, stdout } = render(endpoint, port);
      expect(status).toBe(0);
      expect(stdout).toContain(`OTEL_EXPORTER_OTLP_ENDPOINT: ${endpoint}`);
      expect(stdout).toContain(`${monitoring}\n      ports:\n        - {port: ${port}, protocol: TCP}`);

      const other = render(endpoint, 4319);
      expect(other.status).not.toBe(0);
      expect(other.stderr).toContain("networkPolicy.egress.traces.port must be the port of tracing.endpoint");
    });
  });
});

describe("the network policy", () => {
  interface Values {
    env: Record<string, string>;
    networkPolicy: { egress: { nats: { port: number }; keycloak: { port: number } } };
  }
  const values = parse(read("helm/values.yaml")) as Values;

  it("is on in production", () => {
    expect(parse(read("helm/values-prod.yaml"))).toMatchObject({ networkPolicy: { enabled: true } });
  });

  it("opens the ports that the URLs of the bot dial", () => {
    const { nats, keycloak } = values.networkPolicy.egress;
    expect(String(nats.port)).toBe(new URL(values.env.NATS_URL!).port);
    expect(String(keycloak.port)).toBe(new URL(values.env.KEYCLOAK_URL!).port);
  });

  it("refuses a destination without labels, which would open the port to every Pod", () => {
    const validate = new Ajv({ strict: false, validateSchema: false }).compile(JSON.parse(read("helm/values.schema.json")) as object);
    expect(validate(values)).toBe(true);
    expect(validate({ ...values, networkPolicy: { ...values.networkPolicy, enabled: true, egress: { ...values.networkPolicy.egress, trading: { podLabels: {} } } } })).toBe(false);
  });
});
