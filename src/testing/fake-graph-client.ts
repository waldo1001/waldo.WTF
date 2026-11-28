import type {
  GraphClient,
  GraphDeltaResponse,
  GraphMessage,
  GraphMessageLocation,
  WellKnownMailFolder,
} from "../sources/graph.js";

export type FakeGraphStep =
  | { kind: "ok"; response: GraphDeltaResponse }
  | { kind: "error"; error: Error };

export interface FakeGraphScript {
  steps: FakeGraphStep[];
  // Jarvis D lookups. Absent entries behave like Graph 404 / no hit.
  // A value that is an Error is thrown instead.
  messages?: Record<string, GraphMessage | Error>;
  byInternetMessageId?: Record<string, GraphMessageLocation[] | Error>;
  wellKnownFolders?: Partial<Record<WellKnownMailFolder, string | Error>>;
}

export class FakeGraphClient implements GraphClient {
  readonly calls: Array<{ url: string; token: string }> = [];
  readonly lookups: Array<{
    method: "getMessage" | "findMessagesByInternetMessageId" | "getWellKnownFolderId";
    arg: string;
    token: string;
  }> = [];
  private index = 0;

  constructor(private readonly script: FakeGraphScript) {}

  async getDelta(url: string, token: string): Promise<GraphDeltaResponse> {
    this.calls.push({ url, token });
    const step = this.script.steps[this.index];
    if (!step) {
      throw new Error(
        `FakeGraphClient: no scripted response for call #${this.index + 1} to ${url}`,
      );
    }
    this.index += 1;
    if (step.kind === "error") throw step.error;
    return step.response;
  }

  async getMessage(id: string, token: string): Promise<GraphMessage | undefined> {
    this.lookups.push({ method: "getMessage", arg: id, token });
    return unwrap(this.script.messages?.[id]);
  }

  async findMessagesByInternetMessageId(
    internetMessageId: string,
    token: string,
  ): Promise<GraphMessageLocation[]> {
    this.lookups.push({ method: "findMessagesByInternetMessageId", arg: internetMessageId, token });
    return unwrap(this.script.byInternetMessageId?.[internetMessageId]) ?? [];
  }

  async getWellKnownFolderId(
    name: WellKnownMailFolder,
    token: string,
  ): Promise<string | undefined> {
    this.lookups.push({ method: "getWellKnownFolderId", arg: name, token });
    return unwrap(this.script.wellKnownFolders?.[name]);
  }

  get remainingSteps(): number {
    return this.script.steps.length - this.index;
  }
}

function unwrap<T>(v: T | Error | undefined): T | undefined {
  if (v instanceof Error) throw v;
  return v;
}
