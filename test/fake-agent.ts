// A stand-in ACP agent for tests: no model, no container.
// A prompt containing FAIL is answered with an error (like a usage limit); any other prompt
// gets a progress message, one tool call, then "Echo: <prompt>".
// With FAKE_AGENT_HOME set, it keeps its own transcript there (record.jsonl), as a real agent would.
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { agent, methods, ndJsonStream, PROTOCOL_VERSION, RequestError } from "@agentclientprotocol/sdk";

let model = "fake/a";
const options = () => [
  { id: "model", name: "Model", category: "model", type: "select" as const, currentValue: model, options: [{ value: "fake/a", name: "A" }, { value: "fake/b", name: "B" }] },
];

const app = agent({ name: "fake" })
  .onRequest(methods.agent.initialize, () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: {}, agentInfo: { name: "fake-agent", version: "1.0" } }))
  // A session in /hang never answers, like an agent stuck while starting up.
  .onRequest(methods.agent.session.new, ({ params }) => (params.cwd === "/hang" ? new Promise<never>(() => {}) : { sessionId: "s1", configOptions: options() }))
  .onRequest(methods.agent.session.setConfigOption, ({ params }) => {
    model = String(params.value);
    return { configOptions: options() };
  })
  .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    const text = params.prompt.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
    if (text.includes("FAIL")) throw new RequestError(-32603, "usage limit reached");
    const update = (body: any) => client.notify(methods.client.session.update, { sessionId: params.sessionId, update: body });
    await update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Working on it." } });
    await update({ sessionUpdate: "tool_call", toolCallId: "t1", title: "bash: ls", kind: "execute", status: "in_progress" });
    await update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" });
    const answer = `Echo (${model}): ${text}`;
    await update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: answer } });
    if (process.env.FAKE_AGENT_HOME) appendFileSync(join(process.env.FAKE_AGENT_HOME, "record.jsonl"), JSON.stringify({ user: text, agent: answer }) + "\n");
    return { stopReason: "end_turn" as const };
  });

const connection = app.connect(ndJsonStream(Writable.toWeb(process.stdout) as WritableStream<Uint8Array>, Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>));
await connection.closed;
