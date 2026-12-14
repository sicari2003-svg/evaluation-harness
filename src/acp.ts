// The harness's side of ACP: start the agent (in its container), talk to it over stdin/stdout,
// and record every message in events.jsonl.
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import {
  client,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  type AnyMessage,
  type ClientConnection,
  type InitializeResponse,
  type SessionConfigOption,
  type SessionUpdate,
  type StopReason,
  type Stream,
} from "@agentclientprotocol/sdk";

export type Turn = {
  /** The agent's text after its last tool call: its final message for this turn. */
  text: string;
  stopReason: StopReason;
  toolCalls: number;
};

/** Pass every message through, writing a copy to the events file. */
function recorded(stream: Stream, file?: string): Stream {
  const log = (direction: string) =>
    new TransformStream<AnyMessage, AnyMessage>({
      transform(message, controller) {
        if (file) appendFileSync(file, JSON.stringify({ time: new Date().toISOString(), direction, message }) + "\n");
        controller.enqueue(message);
      },
    });
  const outgoing = log("to-agent");
  outgoing.readable.pipeTo(stream.writable).catch(() => {});
  return { readable: stream.readable.pipeThrough(log("from-agent")), writable: outgoing.writable };
}

/** The session's model option: a select with category "model" or id "model". The ACP spec says
 * category is only a UX hint that clients must not rely on, so the id is accepted too. */
export function modelOption(options: SessionConfigOption[] | null | undefined) {
  const option = options?.find((entry) => entry.category === "model") ?? options?.find((entry) => entry.id === "model");
  return option?.type === "select" ? option : undefined;
}

export const optionValues = (option: NonNullable<ReturnType<typeof modelOption>>) =>
  option.options.flatMap((entry) => ("options" in entry ? entry.options : [entry])).map((entry) => entry.value);

export class Agent {
  process: ChildProcess;
  connection: ClientConnection;
  exited: Promise<number | null>;
  private onUpdate?: (update: SessionUpdate) => void;

  constructor(command: string, args: string[], options: { events?: string; stderr?: (text: string) => void; env?: Record<string, string> }) {
    this.process = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...options.env } });
    this.process.stderr!.on("data", (chunk) => options.stderr?.(String(chunk)));
    this.exited = new Promise((done) => this.process.on("close", (code) => done(code)));
    this.process.on("error", (error) => options.stderr?.(`could not start ${command}: ${error.message}\n`));
    const stream = ndJsonStream(
      Writable.toWeb(this.process.stdin!) as WritableStream<Uint8Array>,
      Readable.toWeb(this.process.stdout!) as ReadableStream<Uint8Array>,
    );
    this.connection = client({ name: "evalh" })
      .onNotification(methods.client.session.update, ({ params }) => this.onUpdate?.(params.update))
      // The agent runs sandboxed, so every permission request is approved.
      .onRequest(methods.client.session.requestPermission, ({ params }) => {
        const allow = params.options.find((option) => option.kind === "allow_always") ?? params.options.find((option) => option.kind === "allow_once") ?? params.options[0];
        return allow ? { outcome: { outcome: "selected", optionId: allow.optionId } } : { outcome: { outcome: "cancelled" } };
      })
      .connect(recorded(stream, options.events));
  }

  /** How long a setup request (initialize, session/new, choosing the model) may take. Turns have no limit. */
  setupTimeoutMs = 60_000;

  /** A setup request's reply, or an error if the agent takes too long or exits first. */
  private guarded<T>(what: string, reply: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, fail) => {
      timer = setTimeout(() => fail(new Error(`no answer to ${what} after ${this.setupTimeoutMs / 1000}s`)), this.setupTimeoutMs);
      timer.unref();
    });
    const exited = this.exited.then((code) => Promise.reject(new Error(`the agent exited (code ${code}) before answering ${what}`)));
    exited.catch(() => {}); // not an error once the reply has come
    return Promise.race([reply, timeout, exited]).finally(() => clearTimeout(timer));
  }

  /** The handshake: protocol version and capabilities. No model calls. */
  async initialize(): Promise<InitializeResponse> {
    return this.guarded(
      "initialize",
      this.connection.agent.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: { name: "evalh", version: "0.1.0" },
      }),
    );
  }

  async newSession(cwd: string) {
    return this.guarded("session/new", this.connection.agent.request(methods.agent.session.new, { cwd, mcpServers: [] }));
  }

  /** Choose the model through the session's model config option. */
  async setModel(sessionId: string, options: SessionConfigOption[] | null | undefined, model: string) {
    const option = modelOption(options);
    if (!option) throw new Error("the agent offers no models over ACP (it may not support model selection, or it has no working login)");
    const values = optionValues(option);
    if (!values.includes(model)) throw new Error(`the agent has no model "${model}". It offers: ${values.join(", ")}`);
    await this.guarded("choosing the model", this.connection.agent.request(methods.agent.session.setConfigOption, { sessionId, configId: option.id, value: model }));
  }

  /** Send one message and wait for the agent's turn to end. Rejects on an agent error. */
  async turn(sessionId: string, text: string, show?: (update: SessionUpdate) => void): Promise<Turn> {
    let finalText = "";
    let toolCalls = 0;
    this.onUpdate = (update) => {
      show?.(update);
      if (update.sessionUpdate === "tool_call") {
        toolCalls++;
        finalText = "";
      } else if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
        finalText += update.content.text;
      }
    };
    try {
      const exited = this.exited.then((code) => Promise.reject(new Error(`the agent exited (code ${code}) during its turn`)));
      const reply = await Promise.race([
        this.connection.agent.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text }] }),
        exited,
      ]);
      return { text: finalText.trim(), stopReason: reply.stopReason, toolCalls };
    } finally {
      this.onUpdate = undefined;
    }
  }

  async cancel(sessionId: string) {
    await this.connection.agent.notify(methods.agent.session.cancel, { sessionId }).catch(() => {});
  }

  /** Close stdin (the agent should exit), then kill it if it hasn't after a few seconds. */
  async close() {
    this.connection.close();
    this.process.stdin?.end();
    const timer = setTimeout(() => this.process.kill("SIGTERM"), 5000);
    await this.exited;
    clearTimeout(timer);
  }
}
