import type { McpPoolOptions } from "@cubicecho/agent-mcp-pool";
import { type ConnectableServer, memoryTransport } from "@cubicecho/agent-mcp-pool/testing";
import {
  createMcpServer,
  inputRequired,
  type McpServer,
  type McpServerFactory,
  ProtocolEra,
  type ServerCapabilities,
} from "@cubicecho/mcp-host";
import { serveStdio } from "@cubicecho/mcp-host/stdio";
import { createMcp } from "../../server/mcp.ts";
import { mcpServerSchema } from "../../shared/types.ts";

/**
 * In-process MCP servers that page everything they list, for the prompt and resource tests to
 * reach through the real pool rather than a stand-in for one.
 *
 * Two items to a page, so every listing of more than two is only whole if the reader followed
 * `nextCursor` — which is the bug these replaced: `resources/list` was read once, and a server that
 * paginates showed a model its first page and nothing to say there was more.
 */

/** One page of `items`, from the offset the cursor names. */
function page<T>(items: T[], cursor: string | undefined, size = 2) {
  const start = cursor ? Number(cursor) : 0;
  const next = start + size;
  return {
    items: items.slice(start, next),
    nextCursor: next < items.length ? String(next) : undefined,
  };
}

const PROMPTS = ["one", "two", "three", "four", "five"].map((name) => ({
  name,
  title: `Prompt ${name}`,
  arguments: [{ name: "topic", required: name === "one" }],
}));
const RESOURCES = [1, 2, 3, 4, 5].map((n) => ({
  uri: `doc://${n}`,
  name: `Doc ${n}`,
  mimeType: "text/plain",
}));
const TEMPLATES = ["a", "b", "c"].map((name) => ({
  uriTemplate: `doc://${name}/{path}`,
  name: `Under ${name}`,
}));
const TOPICS = ["mcp", "models", "memory", "routing"];

/** The low-level server a fixture sets its handlers on, by method name. */
type Handlers = McpServer["server"];

/**
 * One fixture server, speaking the era the test asked for: both, settling on the modern era as a
 * current server does, or only the legacy handshake, as a server on an older SDK does.
 *
 * It declares `capabilities` and nothing else, so the prompt and resource servers list no tools.
 * Since agent-mcp-pool 3.16.1 a server whose handshake does not declare `tools` connects and is
 * listed no tools, where it used to be listed them anyway and fail.
 *
 * @param era - The era to serve.
 * @param name - The server's name.
 * @param capabilities - What it declares.
 * @param handlers - Sets its request handlers on each instance.
 * @returns A server that connects once, as `memoryTransport` builds one per connection.
 */
function serverWith(
  era: ProtocolEra,
  name: string,
  capabilities: ServerCapabilities,
  handlers: (server: Handlers) => void,
): ConnectableServer {
  const factory: McpServerFactory = createMcpServer({
    name,
    version: "0.0.1",
    capabilities,
    register: (server) => handlers(server.server),
  });
  return {
    async connect(transport) {
      if (era === ProtocolEra.Legacy) {
        await (await factory({ era })).connect(transport);
        return;
      }
      serveStdio(factory, { transport });
    },
  };
}

/** A server holding five prompts, five resources and three templates, two to a page. */
function docsServer(server: Handlers) {
  server.setRequestHandler("prompts/list", ({ params }) => {
    const { items, nextCursor } = page(PROMPTS, params?.cursor);
    return { prompts: items, nextCursor };
  });
  server.setRequestHandler("prompts/get", ({ params }) => ({
    messages: [
      {
        role: "user",
        content: { type: "text", text: `${params.name} about ${params.arguments?.topic ?? "?"}` },
      },
    ],
  }));
  server.setRequestHandler("resources/list", ({ params }) => {
    const { items, nextCursor } = page(RESOURCES, params?.cursor);
    return { resources: items, nextCursor };
  });
  server.setRequestHandler("resources/templates/list", ({ params }) => {
    const { items, nextCursor } = page(TEMPLATES, params?.cursor);
    return { resourceTemplates: items, nextCursor };
  });
  server.setRequestHandler("resources/read", ({ params }) => {
    if (params.uri === "doc://image") {
      return { contents: [{ uri: params.uri, mimeType: "image/png", blob: "aGk=" }] };
    }
    if (params.uri.startsWith("doc://") === false || params.uri === "doc://gone") {
      throw new Error(`${params.uri} is not here`);
    }
    return {
      contents: [{ uri: params.uri, mimeType: "text/plain", text: `text of ${params.uri}` }],
    };
  });
  // The topic narrows by prefix, and by the other arguments where any were sent: `context`
  // reaching the server is what lets one argument's suggestions depend on another's value.
  server.setRequestHandler("completion/complete", ({ params }) => {
    const prefix = params.argument.value;
    const narrowed = params.context?.arguments?.only;
    const values = TOPICS.filter(
      (topic) => topic.startsWith(prefix) && (narrowed === undefined || topic === narrowed),
    );
    return { completion: { values } };
  });
}

/** A server that declares prompts and resources and fails to list either. */
function brokenServer(server: Handlers) {
  server.setRequestHandler("prompts/list", () => {
    throw new Error("prompts are down");
  });
  server.setRequestHandler("resources/list", () => {
    throw new Error("resources are down");
  });
  server.setRequestHandler("resources/read", ({ params }) => {
    throw new Error(`${params.uri} is not here`);
  });
}

/** A server that holds one uri no listing names, as a `resource_link` would hand one over. */
function linkServer(server: Handlers) {
  server.setRequestHandler("resources/list", () => ({ resources: [] }));
  server.setRequestHandler("resources/read", ({ params }) => {
    if (params.uri !== "link://1") {
      throw new Error(`${params.uri} is not here`);
    }
    return { contents: [{ uri: params.uri, text: "the linked contents" }] };
  });
}

/** A server with tools and nothing else, which no prompt or resource listing should ask. */
function toolsServer(server: Handlers) {
  server.setRequestHandler("tools/list", () => ({ tools: [] }));
}

/** The key the `asks` server's question is answered under. */
const BRANCH_KEY = "branch";

/** The question `asks` puts to whoever made the call, and the form it wants filled in. */
export const BRANCH_QUESTION = {
  message: "Which branch should I push to?",
  requestedSchema: {
    type: "object" as const,
    properties: {
      branch: { type: "string" as const, title: "Branch", enum: ["main", "dev"] },
      force: { type: "boolean" as const, title: "Force push" },
    },
    required: ["branch"],
  },
};

/**
 * A server whose one tool asks the person a question mid-call and answers with what it was told,
 * as a server that wants a confirmation before it writes would.
 */
function asksServer(server: Handlers) {
  server.setRequestHandler("tools/list", () => ({
    tools: [
      { name: "push", description: "Pushes, asking where.", inputSchema: { type: "object" } },
    ],
  }));
  // Asked as an input request: a modern client gets it in the result and calls again with the
  // answer, and the SDK puts it to a legacy client as an elicitation request mid-call.
  server.setRequestHandler("tools/call", (_request, ctx) => {
    const answer = ctx.mcpReq.inputResponses?.[BRANCH_KEY];
    if (answer === undefined) {
      return inputRequired({
        inputRequests: { [BRANCH_KEY]: inputRequired.elicit(BRANCH_QUESTION) },
      });
    }
    return { content: [{ type: "text", text: JSON.stringify(answer) }] };
  });
}

/** Every call the memory server was made, in order, with the arguments as they reached it. */
export const remembered: { tool: string; args: Record<string, unknown> }[] = [];

/**
 * A memory server as a host's hooks reach it: `recall` before a turn, `remember` after it and
 * `file` ahead of a fold, all three hidden from the model, beside one tool the model may call.
 * What each is called with is kept in `remembered`, which is what a memory server files under.
 */
function memoryServer(server: Handlers) {
  const names = ["recall", "remember", "file", "lookup"];
  server.setRequestHandler("tools/list", () => ({
    tools: names.map((name) => ({
      name,
      description: `${name}s.`,
      inputSchema: { type: "object" },
    })),
  }));
  server.setRequestHandler("tools/call", ({ params }) => {
    remembered.push({ tool: params.name, args: params.arguments ?? {} });
    const text = params.name === "recall" ? "likes tea" : `${params.name} done`;
    return { content: [{ type: "text", text }] };
  });
}

/** The row fields beyond the transport that a fixture server is configured with. */
const MEMORY_ROW = {
  hiddenTools: ["recall", "remember", "file"],
  hooks: [
    {
      id: "recall",
      on: "beforeExchange",
      tool: "recall",
      inject: true,
      args: { query: "{{prompt}}" },
    },
    {
      id: "remember",
      on: "afterExchange",
      tool: "remember",
      args: {
        session: "{{session.id}}",
        index: "{{turn.index}}",
        prompt: "{{prompt}}",
        reply: "{{reply}}",
        turns: "{{turn.messages}}",
      },
    },
    { id: "file", on: "beforeCompact", tool: "file", args: { turns: "{{compacting}}" } },
  ],
};

/** Each fixture server: what it declares, and its handlers. */
const SERVERS = {
  memory: { capabilities: { tools: {} }, handlers: memoryServer },
  docs: { capabilities: { prompts: {}, resources: {}, completions: {} }, handlers: docsServer },
  broken: { capabilities: { prompts: {}, resources: {} }, handlers: brokenServer },
  links: { capabilities: { resources: {} }, handlers: linkServer },
  tools: { capabilities: { tools: {} }, handlers: toolsServer },
  asks: { capabilities: { tools: {} }, handlers: asksServer },
} satisfies Record<
  string,
  { capabilities: ServerCapabilities; handlers: (server: Handlers) => void }
>;
export type FixtureServer = keyof typeof SERVERS;

/** A min-agent row for one fixture server, labelled so a test can tell label from id. */
const row = (id: FixtureServer) =>
  mcpServerSchema.parse({
    id,
    label: `${id} server`,
    transport: "http",
    url: `memory://${id}`,
    ...(id === "memory" ? MEMORY_ROW : {}),
  });

/** The eras every fixture-backed suite runs on, for `describe.each(FIXTURE_ERAS)`. */
export const FIXTURE_ERAS = [ProtocolEra.Modern, ProtocolEra.Legacy];

/**
 * The fixture servers, each built to serve one era.
 *
 * @param era - The era every server speaks.
 * @returns A builder per server name, for `memoryTransport`.
 */
function serversIn(era: ProtocolEra) {
  const servers: Record<string, () => ConnectableServer> = {};
  for (const [name, { capabilities, handlers }] of Object.entries(SERVERS)) {
    servers[name] = () => serverWith(era, name, capabilities, handlers);
  }
  return servers;
}

/**
 * The app's MCP servers, connected to the named fixtures in that order.
 *
 * @param era - The era the fixture servers speak.
 * @param ids - The fixture servers to configure.
 * @returns The connected servers; `shutdown()` them after.
 */
export async function connectFixtures(era: ProtocolEra, ...ids: FixtureServer[]) {
  return connectFixturesWith(era, {}, ...ids);
}

/**
 * `connectFixtures` with pool options laid over the app's — a call timeout short enough to run
 * out inside a test.
 *
 * @param era - The era the fixture servers speak.
 * @param options - Pool options laid over the app's.
 * @param ids - The fixture servers to configure.
 * @returns The connected servers; `shutdown()` them after.
 */
export async function connectFixturesWith(
  era: ProtocolEra,
  options: McpPoolOptions,
  ...ids: FixtureServer[]
) {
  const mcp = createMcp({ createTransport: memoryTransport(serversIn(era)), log: {}, ...options });
  await mcp.sync(ids.map(row));
  return mcp;
}
