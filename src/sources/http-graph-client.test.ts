import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DeltaTokenInvalidError,
  GraphRateLimitedError,
  TokenExpiredError,
} from "./graph.js";
import { createFetchWithTimeout } from "./fetch-with-timeout.js";
import {
  HttpGraphClient,
  type FetchLike,
  type FetchLikeResponse,
} from "./http-graph-client.js";

interface ScriptedCall {
  url: string;
  headers: Record<string, string>;
}

function response(init: {
  status: number;
  body?: string;
  headers?: Record<string, string>;
}): FetchLikeResponse {
  const hdrs = init.headers ?? {};
  return {
    status: init.status,
    headers: {
      get(name: string) {
        const key = Object.keys(hdrs).find(
          (k) => k.toLowerCase() === name.toLowerCase(),
        );
        return key ? hdrs[key] : null;
      },
    },
    async text() {
      return init.body ?? "";
    },
  };
}

function scriptFetch(
  steps: FetchLikeResponse[],
): { fetch: FetchLike; calls: ScriptedCall[] } {
  const calls: ScriptedCall[] = [];
  let i = 0;
  const fetch: FetchLike = async (url, init) => {
    calls.push({
      url,
      headers: { ...(init?.headers ?? {}) },
    });
    const step = steps[i++];
    if (!step) {
      throw new Error(`scriptFetch: no scripted response for call #${i}`);
    }
    return step;
  };
  return { fetch, calls };
}

describe("HttpGraphClient", () => {
  it("getDelta hits baseUrl + relative path with bearer token and Prefer header", async () => {
    const { fetch, calls } = scriptFetch([
      response({
        status: 200,
        body: JSON.stringify({ value: [] }),
      }),
    ]);
    const client = new HttpGraphClient({ fetch });

    await client.getDelta("/me/mailFolders/inbox/messages/delta", "tok-1");

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(
      "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta",
    );
    expect(calls[0]!.headers["Authorization"]).toBe("Bearer tok-1");
    expect(calls[0]!.headers["Accept"]).toBe("application/json");
    expect(calls[0]!.headers["Prefer"]).toBe("odata.maxpagesize=50");
  });

  it("getDelta uses absolute nextLink url as-is", async () => {
    const nextLink =
      "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$skiptoken=abc123";
    const { fetch, calls } = scriptFetch([
      response({ status: 200, body: JSON.stringify({ value: [] }) }),
    ]);
    const client = new HttpGraphClient({ fetch });

    await client.getDelta(nextLink, "tok");

    expect(calls[0]!.url).toBe(nextLink);
  });

  it("getDelta returns parsed JSON with value/@odata.nextLink/@odata.deltaLink", async () => {
    const payload = {
      value: [
        {
          id: "AAMk-1",
          receivedDateTime: "2026-04-13T09:00:00Z",
          subject: "hello",
        },
      ],
      "@odata.nextLink": "https://graph.microsoft.com/v1.0/next?skip=1",
      "@odata.deltaLink":
        "https://graph.microsoft.com/v1.0/delta?token=zz",
    };
    const { fetch } = scriptFetch([
      response({ status: 200, body: JSON.stringify(payload) }),
    ]);
    const client = new HttpGraphClient({ fetch });

    const result = await client.getDelta("/me/mailFolders/inbox/messages/delta", "t");

    expect(result).toEqual(payload);
  });

  it("getDelta throws TokenExpiredError on HTTP 401", async () => {
    const { fetch } = scriptFetch([
      response({ status: 401, body: "unauthorized" }),
    ]);
    const client = new HttpGraphClient({ fetch });

    await expect(client.getDelta("/delta", "t")).rejects.toBeInstanceOf(
      TokenExpiredError,
    );
  });

  it("getDelta throws GraphRateLimitedError carrying Retry-After seconds", async () => {
    const cases: Array<{
      header: Record<string, string>;
      expected: number;
    }> = [
      { header: { "Retry-After": "42" }, expected: 42 },
      { header: {}, expected: 60 },
      { header: { "Retry-After": "abc" }, expected: 60 },
    ];

    for (const tc of cases) {
      const { fetch } = scriptFetch([
        response({ status: 429, body: "", headers: tc.header }),
      ]);
      const client = new HttpGraphClient({ fetch });
      try {
        await client.getDelta("/delta", "t");
        expect.fail("expected throw");
      } catch (caught) {
        expect(caught).toBeInstanceOf(GraphRateLimitedError);
        expect((caught as GraphRateLimitedError).retryAfterSeconds).toBe(
          tc.expected,
        );
      }
    }
  });

  it("getDelta throws DeltaTokenInvalidError on HTTP 410", async () => {
    const { fetch } = scriptFetch([
      response({ status: 410, body: "gone" }),
    ]);
    const client = new HttpGraphClient({ fetch });

    await expect(client.getDelta("/delta", "t")).rejects.toBeInstanceOf(
      DeltaTokenInvalidError,
    );
  });

  it("getDelta throws a descriptive Error on HTTP 500", async () => {
    const longBody = "x".repeat(500);
    const { fetch } = scriptFetch([
      response({ status: 500, body: longBody }),
    ]);
    const client = new HttpGraphClient({ fetch });

    try {
      await client.getDelta("/delta", "t");
      expect.fail("expected throw");
    } catch (caught) {
      const err = caught as Error;
      expect(err).toBeInstanceOf(Error);
      expect(err.message).toContain("500");
      // excerpt must be ≤200 chars from the body
      const excerpt = err.message.split("500: ")[1] ?? "";
      expect(excerpt.length).toBeLessThanOrEqual(200);
    }

    // 403 also hits the generic branch
    const { fetch: fetch403 } = scriptFetch([
      response({ status: 403, body: "forbidden" }),
    ]);
    const client403 = new HttpGraphClient({ fetch: fetch403 });
    await expect(client403.getDelta("/delta", "t")).rejects.toThrowError(
      /403/,
    );
  });

  it("thrown errors do not leak the bearer token", async () => {
    const secret = "tok-SECRET-do-not-leak";
    const statuses = [401, 403, 410, 429, 500];
    for (const status of statuses) {
      const { fetch } = scriptFetch([
        response({ status, body: `boom ${secret}` }),
      ]);
      const client = new HttpGraphClient({ fetch });
      try {
        await client.getDelta("/delta", secret);
        expect.fail("expected throw");
      } catch (caught) {
        expect((caught as Error).message).not.toContain(secret);
      }
    }
  });
});

describe("HttpGraphClient with fetchWithTimeout", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("aborts via fetchWithTimeout default when inner fetch hangs", async () => {
    const inner: FetchLike = (_url, init) =>
      new Promise<FetchLikeResponse>((_resolve, reject) => {
        const sig = init?.signal;
        sig?.addEventListener(
          "abort",
          () => reject(sig.reason),
          { once: true },
        );
      });
    const wrapped = createFetchWithTimeout({
      fetch: inner,
      defaultTimeoutMs: 100,
    });
    const client = new HttpGraphClient({ fetch: wrapped });

    const promise = client.getDelta("/me/messages/delta", "tok-secret");
    promise.catch(() => {});

    await vi.advanceTimersByTimeAsync(100);
    await expect(promise).rejects.toMatchObject({ name: "TimeoutError" });
  });
});

describe("HttpGraphClient mail-state lookups (Jarvis D)", () => {
  const ok = (body: unknown) => response({ status: 200, body: JSON.stringify(body) });

  it("getMessage GETs /me/messages/{id} (id URL-encoded) with the bearer and returns the payload", async () => {
    const { fetch, calls } = scriptFetch([ok({ id: "AA/b+c=", receivedDateTime: "2026-04-01T09:00:00Z" })]);
    const client = new HttpGraphClient({ fetch, baseUrl: "https://graph.test/v1.0" });
    const m = await client.getMessage("AA/b+c=", "tok");
    expect(calls[0]?.url).toBe("https://graph.test/v1.0/me/messages/AA%2Fb%2Bc%3D");
    expect(calls[0]?.headers.Authorization).toBe("Bearer tok");
    expect(m?.receivedDateTime).toBe("2026-04-01T09:00:00Z");
  });

  it("getMessage returns undefined on 404", async () => {
    const { fetch } = scriptFetch([response({ status: 404, body: "{}" })]);
    const client = new HttpGraphClient({ fetch });
    expect(await client.getMessage("x", "tok")).toBeUndefined();
  });

  it("getMessage maps 401 and 429 like getDelta and throws on 500 without leaking the token", async () => {
    const client = (status: number, headers?: Record<string, string>) =>
      new HttpGraphClient({
        fetch: scriptFetch([response({ status, body: "boom secret-tok", ...(headers && { headers }) })]).fetch,
      });
    await expect(client(401).getMessage("x", "secret-tok")).rejects.toBeInstanceOf(TokenExpiredError);
    await expect(client(429, { "Retry-After": "7" }).getMessage("x", "secret-tok")).rejects.toMatchObject({
      retryAfterSeconds: 7,
    });
    const err = await client(500).getMessage("x", "secret-tok").catch((e: unknown) => e as Error);
    expect(err.message).toContain("HTTP 500");
    expect(err.message).not.toContain("secret-tok");
  });

  it("findMessagesByInternetMessageId filters on internetMessageId with quotes doubled, URL-encoded, and selects the state fields", async () => {
    const { fetch, calls } = scriptFetch([
      ok({ value: [{ id: "n1", parentFolderId: "f-arch", isRead: true }] }),
    ]);
    const client = new HttpGraphClient({ fetch, baseUrl: "https://graph.test/v1.0" });
    const hits = await client.findMessagesByInternetMessageId("<o'neil+1@example.test>", "tok");
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe("/v1.0/me/messages");
    expect(url.searchParams.get("$filter")).toBe(
      "internetMessageId eq '<o''neil+1@example.test>'",
    );
    expect(url.searchParams.get("$select")).toBe(
      "id,parentFolderId,isRead,flag,categories,importance",
    );
    expect(calls[0]!.url).not.toContain("+1@");
    expect(hits).toEqual([{ id: "n1", parentFolderId: "f-arch", isRead: true }]);
  });

  it("findMessagesByInternetMessageId returns [] when value is missing", async () => {
    const { fetch } = scriptFetch([ok({})]);
    const client = new HttpGraphClient({ fetch });
    expect(await client.findMessagesByInternetMessageId("<a@example.test>", "tok")).toEqual([]);
  });

  it("getWellKnownFolderId GETs /me/mailFolders/{name}?$select=id and returns the id; 404 -> undefined", async () => {
    const { fetch, calls } = scriptFetch([ok({ id: "f-arch" }), response({ status: 404 })]);
    const client = new HttpGraphClient({ fetch, baseUrl: "https://graph.test/v1.0" });
    expect(await client.getWellKnownFolderId("archive", "tok")).toBe("f-arch");
    expect(calls[0]?.url).toBe("https://graph.test/v1.0/me/mailFolders/archive?$select=id");
    expect(await client.getWellKnownFolderId("archive", "tok")).toBeUndefined();
  });

  it("lookups send GET, redact the token as [redacted], and parse Retry-After like getDelta", async () => {
    const calls: { method?: string }[] = [];
    const fetch: FetchLike = async (_url, init) => {
      calls.push({ method: init?.method });
      return response({ status: 500, body: "x tok-abc y" });
    };
    const err = await new HttpGraphClient({ fetch }).getMessage("m", "tok-abc").catch((e: unknown) => e as Error);
    expect(calls[0]?.method).toBe("GET");
    expect(err.message).toBe("graph request failed: HTTP 500: x [redacted] y");
    const ra = async (h: string) =>
      new HttpGraphClient({
        fetch: scriptFetch([response({ status: 429, headers: { "Retry-After": h } })]).fetch,
      })
        .getWellKnownFolderId("inbox", "t")
        .catch((e: unknown) => (e as { retryAfterSeconds: number }).retryAfterSeconds);
    expect(await ra("0")).toBe(0);
    expect(await ra("-5")).toBe(60);
    expect(await ra("soon")).toBe(60);
  });

  it("a 1xx or 300 status is an error, 299 is not", async () => {
    const run = (status: number) =>
      new HttpGraphClient({ fetch: scriptFetch([response({ status, body: "{\"id\":\"f\"}" })]).fetch })
        .getWellKnownFolderId("inbox", "t");
    await expect(run(199)).rejects.toThrow("HTTP 199");
    await expect(run(300)).rejects.toThrow("HTTP 300");
    expect(await run(299)).toBe("f");
  });

  it("getDelta keeps an absolute http(s) link as-is but prefixes a relative path containing a URL", async () => {
    const { fetch, calls } = scriptFetch([
      response({ status: 200, body: "{\"value\":[]}" }),
      response({ status: 200, body: "{\"value\":[]}" }),
    ]);
    const client = new HttpGraphClient({ fetch, baseUrl: "https://graph.test/v1.0" });
    await client.getDelta("http://other.test/delta", "t");
    await client.getDelta("/me/x?next=https://a.test/", "t");
    expect(calls[0]?.url).toBe("http://other.test/delta");
    expect(calls[1]?.url).toBe("https://graph.test/v1.0/me/x?next=https://a.test/");
  });

  it("getDelta still throws on 404 (only the lookups treat 404 as absent)", async () => {
    const { fetch } = scriptFetch([response({ status: 404, body: "nf" })]);
    const client = new HttpGraphClient({ fetch });
    await expect(client.getDelta("/x", "tok")).rejects.toThrow("HTTP 404");
  });
});
