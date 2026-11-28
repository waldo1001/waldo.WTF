import {
  DeltaTokenInvalidError,
  GraphRateLimitedError,
  TokenExpiredError,
  type GraphClient,
  type GraphDeltaResponse,
  type GraphMessage,
  type GraphMessageLocation,
  type WellKnownMailFolder,
} from "./graph.js";

export interface FetchLikeResponse {
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  text(): Promise<string>;
}

export type FetchLike = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    signal?: AbortSignal;
  },
) => Promise<FetchLikeResponse>;

export interface HttpGraphClientOptions {
  readonly fetch: FetchLike;
  readonly baseUrl?: string;
  readonly preferMaxPageSize?: number;
}

const DEFAULT_BASE_URL = "https://graph.microsoft.com/v1.0";
const DEFAULT_PREFER_MAX_PAGE_SIZE = 50;

export class HttpGraphClient implements GraphClient {
  readonly #fetch: FetchLike;
  readonly #baseUrl: string;
  readonly #preferMaxPageSize: number;

  constructor(opts: HttpGraphClientOptions) {
    this.#fetch = opts.fetch;
    this.#baseUrl = opts.baseUrl ?? DEFAULT_BASE_URL;
    this.#preferMaxPageSize =
      opts.preferMaxPageSize ?? DEFAULT_PREFER_MAX_PAGE_SIZE;
  }

  async getDelta(url: string, token: string): Promise<GraphDeltaResponse> {
    const text = await this.#get(url, token, {
      Prefer: `odata.maxpagesize=${this.#preferMaxPageSize}`,
    });
    return JSON.parse(text) as GraphDeltaResponse;
  }

  async getMessage(id: string, token: string): Promise<GraphMessage | undefined> {
    const text = await this.#get(`/me/messages/${encodeURIComponent(id)}`, token, {}, true);
    return text === undefined ? undefined : (JSON.parse(text) as GraphMessage);
  }

  async findMessagesByInternetMessageId(
    internetMessageId: string,
    token: string,
  ): Promise<GraphMessageLocation[]> {
    // OData string literal: a single quote is escaped by doubling it.
    const filter = `internetMessageId eq '${internetMessageId.replaceAll("'", "''")}'`;
    const select = "id,parentFolderId,isRead,flag,categories,importance";
    const text = await this.#get(
      `/me/messages?$filter=${encodeURIComponent(filter)}&$select=${select}`,
      token,
    );
    const body = JSON.parse(text) as { value?: GraphMessageLocation[] };
    return body.value ?? [];
  }

  async getWellKnownFolderId(
    name: WellKnownMailFolder,
    token: string,
  ): Promise<string | undefined> {
    const text = await this.#get(`/me/mailFolders/${name}?$select=id`, token, {}, true);
    return text === undefined ? undefined : (JSON.parse(text) as { id: string }).id;
  }

  // Shared GET with the error mapping documented on GraphClient. With
  // notFoundIsAbsent, HTTP 404 resolves to undefined instead of throwing.
  async #get(url: string, token: string, extraHeaders?: Record<string, string>): Promise<string>;
  async #get(
    url: string,
    token: string,
    extraHeaders: Record<string, string>,
    notFoundIsAbsent: true,
  ): Promise<string | undefined>;
  async #get(
    url: string,
    token: string,
    extraHeaders: Record<string, string> = {},
    notFoundIsAbsent = false,
  ): Promise<string | undefined> {
    const resolvedUrl = /^https?:\/\//i.test(url) ? url : `${this.#baseUrl}${url}`;
    const res = await this.#fetch(resolvedUrl, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        ...extraHeaders,
      },
    });

    if (res.status === 401) throw new TokenExpiredError();
    if (res.status === 404 && notFoundIsAbsent) return undefined;
    if (res.status === 410) throw new DeltaTokenInvalidError();
    if (res.status === 429) {
      const header = res.headers.get("Retry-After");
      const parsed = header ? Number.parseInt(header, 10) : Number.NaN;
      const retryAfterSeconds = Number.isFinite(parsed) && parsed >= 0 ? parsed : 60;
      throw new GraphRateLimitedError(retryAfterSeconds);
    }
    if (res.status < 200 || res.status >= 300) {
      const raw = (await res.text()).slice(0, 200);
      const body = raw.split(token).join("[redacted]");
      throw new Error(`graph request failed: HTTP ${res.status}: ${body}`);
    }

    return res.text();
  }
}
