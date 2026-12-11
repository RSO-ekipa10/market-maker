import { describe, expect, it } from "vitest";
import { ClientCredentialsTokenProvider, TokenUnavailable } from "../../src/adapters/trading/token-provider.js";
import type { ClientCredentialsOptions } from "../../src/adapters/trading/token-provider.js";
import { TestClock } from "../support/fakes.js";

const TOKEN_URL = "http://keycloak.test/realms/chance/protocol/openid-connect/token";
const SECRET = "client-secret-for-tests"; // hooks:allow test value

type Reply = Response | Error | (() => Promise<Response>);

interface Request {
  url: string;
  method: string | undefined;
  headers: Record<string, string>;
  form: Record<string, string>;
  redirect: RequestInit["redirect"];
}

/** A fetch that serves its replies in order and writes down what it was asked. */
class FakeEndpoint {
  readonly requests: Request[] = [];
  private readonly replies: Reply[];

  constructor(...replies: Reply[]) {
    this.replies = replies;
  }

  readonly fetch = (async (url: string, init?: RequestInit) => {
    this.requests.push({
      url,
      method: init?.method,
      headers: init?.headers as Record<string, string>,
      form: Object.fromEntries(new URLSearchParams(init?.body as string)),
      redirect: init?.redirect,
    });
    const reply = this.replies.shift();
    if (reply === undefined) throw new Error("no reply left");
    if (reply instanceof Error) throw reply;
    return typeof reply === "function" ? reply() : reply;
  }) as typeof fetch;
}

/** `expiresIn` null leaves expires_in out; `extra` is merged over the body. */
function issued(token: string, expiresIn: number | null = 300, extra: Record<string, unknown> = {}): Response {
  const body = { access_token: token, token_type: "Bearer", ...(expiresIn === null ? {} : { expires_in: expiresIn }), ...extra };
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

function providerFor(endpoint: FakeEndpoint, clock = new TestClock(), extra: Partial<ClientCredentialsOptions> = {}) {
  return new ClientCredentialsTokenProvider({ tokenUrl: TOKEN_URL, clientId: "market-maker", clientSecret: SECRET, clock, fetch: endpoint.fetch, ...extra });
}

const failureOf = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => undefined,
    (error: unknown) => error,
  );

describe("ClientCredentialsTokenProvider", () => {
  it("posts the client-credentials grant as a form and refuses to follow a redirect", async () => {
    const endpoint = new FakeEndpoint(issued("first"));
    await expect(providerFor(endpoint).token()).resolves.toBe("first");

    expect(endpoint.requests).toHaveLength(1);
    const [request] = endpoint.requests;
    expect(request).toMatchObject({ url: TOKEN_URL, method: "POST", redirect: "error" });
    expect(request?.headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(request?.form).toEqual({ grant_type: "client_credentials", client_id: "market-maker", client_secret: SECRET });
  });

  it("serves the cached token until the refresh margin before its expiry", async () => {
    const clock = new TestClock();
    const endpoint = new FakeEndpoint(issued("first"), issued("second"));
    const provider = providerFor(endpoint, clock, { refreshBeforeExpiryMs: 30_000 });

    expect(await provider.token()).toBe("first");
    clock.advanceMs(269_000);
    expect(await provider.token()).toBe("first");
    expect(endpoint.requests).toHaveLength(1);

    clock.advanceMs(1_001); // 30 s before the 300 s lifetime ends, and a millisecond more
    expect(await provider.token()).toBe("second");
    expect(endpoint.requests).toHaveLength(2);
  });

  it("lets callers that arrive during a request share its answer", async () => {
    let answer: (response: Response) => void = () => undefined;
    const endpoint = new FakeEndpoint(() => new Promise<Response>((resolve) => (answer = resolve)));
    const provider = providerFor(endpoint);

    const callers = [provider.token(), provider.token(), provider.token()];
    answer(issued("shared"));
    expect(await Promise.all(callers)).toEqual(["shared", "shared", "shared"]);
    expect(endpoint.requests).toHaveLength(1);
  });

  it("uses a token that lives no longer than the margin once and asks again next time", async () => {
    const endpoint = new FakeEndpoint(issued("brief-1", 20), issued("brief-2", 20));
    const provider = providerFor(endpoint, new TestClock(), { refreshBeforeExpiryMs: 30_000 });
    expect(await provider.token()).toBe("brief-1");
    expect(await provider.token()).toBe("brief-2");
    expect(endpoint.requests).toHaveLength(2);
  });

  it("assumes 60 seconds when the answer has no expires_in", async () => {
    const clock = new TestClock();
    const endpoint = new FakeEndpoint(issued("undated", null), issued("renewed", null));
    const provider = providerFor(endpoint, clock, { refreshBeforeExpiryMs: 10_000 });

    expect(await provider.token()).toBe("undated");
    clock.advanceMs(49_000);
    expect(await provider.token()).toBe("undated");
    clock.advanceMs(2_000);
    expect(await provider.token()).toBe("renewed");
  });

  describe("invalidate", () => {
    it("drops the cached token", async () => {
      const endpoint = new FakeEndpoint(issued("first"), issued("second"));
      const provider = providerFor(endpoint);
      expect(await provider.token()).toBe("first");
      provider.invalidate();
      expect(await provider.token()).toBe("second");
    });

    it("keeps a request that was already running from storing its token", async () => {
      let answer: (response: Response) => void = () => undefined;
      const endpoint = new FakeEndpoint(() => new Promise<Response>((resolve) => (answer = resolve)), issued("fresh"));
      const provider = providerFor(endpoint);

      const early = provider.token();
      provider.invalidate();
      answer(issued("stale"));
      expect(await early).toBe("stale"); // whoever asked still gets what came back
      expect(await provider.token()).toBe("fresh"); // but it was not kept
      expect(endpoint.requests).toHaveLength(2);
    });
  });

  it.each([
    ["a status that is not 2xx", () => new Response("{}", { status: 401 }), /answered 401/],
    ["a body that is not JSON", () => new Response("<html>", { status: 200 }), /not JSON/],
    ["a body that is not an object", () => new Response("null", { status: 200 }), /no access_token/],
    ["no access_token", () => new Response(JSON.stringify({ token_type: "Bearer" }), { status: 200 }), /no access_token/],
    ["an empty access_token", () => issued("", 300), /no access_token/],
    ["a token type other than bearer", () => issued("t", 300, { token_type: "mac" }), /not a bearer/],
    ["an expires_in of zero", () => issued("t", 0), /expires_in/],
    ["an expires_in that is no number", () => issued("t", "soon" as unknown as number), /expires_in/],
  ])("fails with TokenUnavailable on %s, remembers nothing of it and never names the secret", async (_name, bad, message) => {
    const endpoint = new FakeEndpoint(bad(), issued("recovered"));
    const provider = providerFor(endpoint);

    const failure = await failureOf(provider.token());
    expect(failure).toBeInstanceOf(TokenUnavailable);
    expect((failure as Error).message).toMatch(message);
    expect((failure as Error).message).not.toContain(SECRET);
    expect(await provider.token()).toBe("recovered");
  });

  it("fails with TokenUnavailable when the endpoint cannot be reached", async () => {
    const endpoint = new FakeEndpoint(new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED") }));
    const failure = await failureOf(providerFor(endpoint).token());
    expect(failure).toBeInstanceOf(TokenUnavailable);
    expect((failure as Error).message).toBe("The token endpoint cannot be reached");
  });

  it("gives up on an endpoint that stays silent past the timeout", async () => {
    const silent = ((_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason as Error));
      })) as typeof fetch;
    const provider = new ClientCredentialsTokenProvider({ tokenUrl: TOKEN_URL, clientId: "market-maker", clientSecret: SECRET, fetch: silent, timeoutMs: 30 });

    const failure = await failureOf(provider.token());
    expect(failure).toBeInstanceOf(TokenUnavailable);
    expect((failure as Error).message).toBe("The token endpoint did not answer in time");
  });
});
