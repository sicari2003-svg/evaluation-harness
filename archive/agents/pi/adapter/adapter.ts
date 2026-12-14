// Pi ACP adapter: speaks ACP on stdin/stdout and drives Pi in RPC mode (pi --mode rpc).
// Pi starts through its normal CLI, so whatever the image sets up (SYSTEM.md, AGENTS.md,
// extensions, settings) works as it does in production.
//
// Environment:
//   PI_SESSION_DIR  passed to Pi as --session-dir
//   PI_ARGS         extra Pi arguments, as a JSON list, e.g. ["--system-prompt", "/opt/prompt.md"]
//
// ACP           Pi RPC
// initialize    answered here
// session/new   start `pi --mode rpc` in cwd; the model list becomes a "model" config option
// set model     set_model
// prompt        prompt, then stream events until agent_settled
// cancel        abort
import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { Readable, Writable } from "node:stream";
import {
  agent,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type AgentContext,
  type SessionConfigOption,
  type StopReason,
  type ToolKind,
} from "@agentclientprotocol/sdk";

const VERSION = "0.1.0";
type PiRecord = Record<string, any>;

/** Pi in RPC mode: commands on stdin, responses and events on stdout, one JSON object per line. */
class Pi {
  process: ChildProcess;
  private count = 0;
  private waiting = new Map<string, (record: PiRecord) => void>();
  private listeners = new Set<(record: PiRecord) => void>();
  exited: Promise<number | null>;

  constructor(cwd: string) {
    const args = ["--mode", "rpc"];
    if (process.env.PI_SESSION_DIR) args.push("--session-dir", process.env.PI_SESSION_DIR);
    if (process.env.PI_ARGS) args.push(...JSON.parse(process.env.PI_ARGS));
    this.process = spawn("pi", args, { cwd, stdio: ["pipe", "pipe", "inherit"] });
    this.exited = new Promise((done) => this.process.on("close", done));
    createInterface({ input: this.process.stdout! }).on("line", (line) => {
      let record: PiRecord;
      try {
        record = JSON.parse(line);
      } catch {
        process.stderr.write(`(not JSON from Pi: ${line.slice(0, 200)})\n`);
        return;
      }
      if (record.type === "response" && this.waiting.has(record.id)) {
        this.waiting.get(record.id)!(record);
        this.waiting.delete(record.id);
      } else {
        for (const listener of this.listeners) listener(record);
      }
    });
  }

  send(record: PiRecord) {
    this.process.stdin!.write(JSON.stringify(record) + "\n");
  }

  /** Send a command and wait for its response. */
  request(type: string, fields: PiRecord = {}): Promise<PiRecord> {
    const id = `acp-${++this.count}`;
    return new Promise((done, fail) => {
      this.waiting.set(id, (record) => (record.success ? done(record.data ?? {}) : fail(new Error(`Pi refused ${type}: ${record.error}`))));
      this.exited.then((code) => fail(new Error(`Pi exited (code ${code})`)));
      this.send({ id, type, ...fields });
    });
  }

  listen(listener: (record: PiRecord) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

const sessions = new Map<string, Pi>();
let nextSession = 0;

function piFor(sessionId: string): Pi {
  const pi = sessions.get(sessionId);
  if (!pi) throw RequestError.invalidParams({ sessionId }, "unknown session");
  return pi;
}

async function modelOption(pi: Pi): Promise<SessionConfigOption[]> {
  const [{ models }, state] = await Promise.all([pi.request("get_available_models"), pi.request("get_state")]);
  const current = state.model ? `${state.model.provider}/${state.model.id}` : "";
  const options = (models as PiRecord[]).map((model) => ({ value: `${model.provider}/${model.id}`, name: model.name ?? model.id }));
  if (!options.length) return [];
  return [{ id: "model", name: "Model", category: "model", type: "select", currentValue: current || options[0].value, options }];
}

function toolKind(name: string): ToolKind {
  if (name === "read" || name === "ls") return "read";
  if (name === "edit" || name === "write") return "edit";
  if (name === "grep" || name === "find") return "search";
  if (name === "bash") return "execute";
  return "other";
}

function toolTitle(name: string, args: PiRecord): string {
  const detail = String(args?.command ?? args?.path ?? args?.pattern ?? "").replace(/\s+/g, " ");
  return detail ? `${name}: ${detail.slice(0, 200)}` : name;
}

function resultText(result: PiRecord | undefined): string {
  const blocks = (result?.content ?? []) as PiRecord[];
  return blocks.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

/** Run one prompt: forward Pi's events as session/update until Pi settles. */
async function prompt(client: AgentContext, sessionId: string, pi: Pi, text: string): Promise<StopReason> {
  const update = (body: PiRecord) => client.notify(methods.client.session.update, { sessionId, update: body as any }).catch(() => {});
  let lastAssistant: PiRecord | undefined;
  let finish!: (aborted: boolean) => void;
  const settled = new Promise<boolean>((done) => (finish = done));
  const stop = pi.listen((record) => {
    switch (record.type) {
      case "message_update": {
        const event = record.assistantMessageEvent ?? {};
        if (event.type === "text_delta") update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: event.delta } });
        if (event.type === "thinking_delta") update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: event.delta } });
        break;
      }
      case "message_end":
        if (record.message?.role === "assistant") lastAssistant = record.message;
        break;
      case "tool_execution_start":
        update({
          sessionUpdate: "tool_call",
          toolCallId: record.toolCallId,
          title: toolTitle(record.toolName, record.args),
          kind: toolKind(record.toolName),
          status: "in_progress",
          rawInput: record.args,
        });
        break;
      case "tool_execution_end":
        update({
          sessionUpdate: "tool_call_update",
          toolCallId: record.toolCallId,
          status: record.isError ? "failed" : "completed",
          content: [{ type: "content", content: { type: "text", text: resultText(record.result) } }],
          rawOutput: record.result,
        });
        break;
      case "extension_ui_request":
        // Dialogs would wait forever with no one to answer them, so cancel them.
        if (["select", "confirm", "input", "editor"].includes(record.method)) pi.send({ type: "extension_ui_response", id: record.id, cancelled: true });
        break;
      case "agent_settled":
        finish(Boolean(record.aborted));
        break;
    }
  });
  try {
    const accepted = await pi.request("prompt", { message: text });
    if (accepted.disposition === "handled") return "end_turn"; // no run started, so no agent_settled comes
    const aborted = await Promise.race([settled, pi.exited.then((code) => Promise.reject(new Error(`Pi exited (code ${code})`)))]);
    if (aborted) return "cancelled";
    if (lastAssistant?.stopReason === "error") {
      // For example a usage limit. The harness pauses on errors.
      throw new RequestError(-32603, lastAssistant.errorMessage ?? "the model call failed", { piStopReason: "error" });
    }
    if (lastAssistant?.stopReason === "length") return "max_tokens";
    return "end_turn";
  } finally {
    stop();
  }
}

const app = agent({ name: "evalh-pi-acp" })
  .onRequest(methods.agent.initialize, () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentCapabilities: { loadSession: false, promptCapabilities: {} },
    agentInfo: { name: "evalh-pi-acp", version: VERSION },
  }))
  .onRequest(methods.agent.session.new, async ({ params }) => {
    const pi = new Pi(params.cwd);
    const sessionId = `pi-${++nextSession}`;
    sessions.set(sessionId, pi);
    return { sessionId, configOptions: await modelOption(pi) };
  })
  .onRequest(methods.agent.session.setConfigOption, async ({ params }) => {
    const pi = piFor(params.sessionId);
    if (params.configId !== "model" || typeof params.value !== "string") throw RequestError.invalidParams(params, "only the model option exists");
    const slash = params.value.indexOf("/");
    await pi.request("set_model", { provider: params.value.slice(0, slash), modelId: params.value.slice(slash + 1) });
    return { configOptions: await modelOption(pi) };
  })
  .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    const text = params.prompt.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
    return { stopReason: await prompt(client, params.sessionId, piFor(params.sessionId), text) };
  })
  .onNotification(methods.agent.session.cancel, async ({ params }) => {
    await sessions.get(params.sessionId)?.request("abort").catch(() => {});
  });

const connection = app.connect(
  ndJsonStream(Writable.toWeb(process.stdout) as WritableStream<Uint8Array>, Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>),
);
await connection.closed;
for (const pi of sessions.values()) pi.process.stdin?.end();
