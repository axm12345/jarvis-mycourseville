// A small read-only MCP server (Streamable HTTP, stateless JSON replies), so the Claude app
// on a phone can ask "what's due", "what am I missing" and "how are my grades" with the
// laptop off. It only ever reads the stored snapshot; `refresh` just asks the cron to sync.

import { finished, gradeRows, missing, overview, upcoming } from "./views.js";

const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const NO_ARGS = { type: "object", properties: {}, additionalProperties: false };

export const TOOLS = [
  {
    name: "overview",
    description:
      "The owner's myCourseVille at a glance: how many assignments are due soon, how many are missing, the next three deadlines, where each course stands (weighted percent of the graded part), and how fresh the data is.",
    inputSchema: NO_ARGS,
  },
  {
    name: "list_assignments",
    description:
      "Assignments from myCourseVille as rows. scope 'upcoming' (default) is everything still due, soonest first, with whether a file is already handed in. scope 'missing' is deadline passed with nothing handed in. scope 'all' is both plus finished work.",
    inputSchema: {
      type: "object",
      properties: { scope: { type: "string", enum: ["upcoming", "missing", "all"] } },
      additionalProperties: false,
    },
  },
  {
    name: "list_grades",
    description:
      "Every graded item from myCourseVille as rows: course, item, score, max, whether the score is released, the group it belongs to and its weight in percent.",
    inputSchema: NO_ARGS,
  },
  {
    name: "refresh",
    description:
      "Ask the cloud to re-read myCourseVille now. It is deliberately slow and gentle (a few requests every 5 minutes), so fresh data appears 10 to 40 minutes later. It runs by itself four times a day.",
    inputSchema: NO_ARGS,
  },
];

function allAssignments(snapshot, nowMs) {
  return [...upcoming(snapshot, nowMs), ...missing(snapshot, nowMs), ...finished(snapshot, nowMs)];
}

// ctx: { snapshot, ctl, nowMs, hasSession, requestSync }
export async function callTool(name, args, ctx) {
  const { snapshot, ctl, nowMs, hasSession } = ctx;
  if (name === "overview") return overview(snapshot, ctl, nowMs, hasSession);
  if (name === "list_assignments") {
    const scope = args?.scope ?? "upcoming";
    const rows =
      scope === "missing" ? missing(snapshot, nowMs) : scope === "all" ? allAssignments(snapshot, nowMs) : upcoming(snapshot, nowMs);
    return { synced_at: snapshot.synced_at, rows };
  }
  if (name === "list_grades") return { synced_at: snapshot.synced_at, rows: gradeRows(snapshot) };
  if (name === "refresh") return { message: await ctx.requestSync() };
  return null;
}

const rpcError = (id, code, message) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

// One JSON-RPC message in, one reply out (undefined for a notification).
export async function handleRpc(message, ctx) {
  if (typeof message !== "object" || message === null || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    return rpcError(message?.id, -32600, "Invalid request");
  }
  const { id, method, params } = message;
  if (id === undefined || id === null) return undefined; // notifications get no reply

  if (method === "initialize") {
    const asked = params?.protocolVersion;
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: "jarvis-mcv", version: "1.0.0" },
        instructions:
          "Read-only view of the owner's myCourseVille (deadlines, missing work, grades). Times are UTC ISO strings; show them in Bangkok time (UTC+7).",
      },
    };
  }
  if (method === "ping") return { jsonrpc: "2.0", id, result: {} };
  if (method === "tools/list") return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
  if (method === "tools/call") {
    const name = params?.name;
    if (!TOOLS.some((tool) => tool.name === name)) return rpcError(id, -32602, `Unknown tool: ${name}`);
    let data;
    try {
      data = await callTool(name, params?.arguments ?? {}, ctx);
    } catch {
      return {
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: "The tool failed. Try again in a minute." }], isError: true },
      };
    }
    return {
      jsonrpc: "2.0",
      id,
      result: { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data },
    };
  }
  return rpcError(id, -32601, `Method not found: ${method}`);
}

// A whole request body: a single message or a batch.
export async function handleBody(body, ctx) {
  if (Array.isArray(body)) {
    if (body.length === 0 || body.length > 20) return rpcError(null, -32600, "Invalid request");
    const replies = [];
    for (const message of body) {
      const reply = await handleRpc(message, ctx);
      if (reply !== undefined) replies.push(reply);
    }
    return replies.length ? replies : undefined;
  }
  return handleRpc(body, ctx);
}
