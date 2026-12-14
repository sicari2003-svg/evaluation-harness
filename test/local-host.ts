// The local adapter at the agent runtime's seam: the fake agent as a local process instead of a
// Docker container. No image is built; the profile's export command runs in the agent home.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentHost } from "../src/runtime.ts";

const FAKE = join(dirname(fileURLToPath(import.meta.url)), "fake-agent.js");
/** The test profiles: agents/fake/profile.json, for the fake agent. */
export const TEST_PROFILES = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "test", "agents");

/** liveExportFails: the export from the running agent fails, as if its container had stopped
 *  answering, so the runtime has to fall back to the saved home. savedExportFails: so does that. */
export function localHost(options: { liveExportFails?: boolean; savedExportFails?: boolean } = {}): AgentHost & { started: string[] } {
  const agents = new Map<string, { child: ChildProcess; home: string; removed?: boolean }>();
  const run = (command: string[], home: string) =>
    new Promise<string>((done, fail) => execFile(command[0], command.slice(1), { cwd: home }, (error, out) => (error ? fail(error) : done(out.trim()))));
  const host = {
    started: [] as string[],
    async build() {
      return { image: "fake-agent", id: "local" };
    },
    start(_profile, _image, name, place) {
      const child = spawn(process.execPath, [FAKE], { stdio: "pipe", cwd: place.workspace, env: { ...process.env, ...place.env, FAKE_AGENT_HOME: place.home } });
      agents.set(name, { child, home: place.home });
      host.started.push(name);
      return child;
    },
    async exportLive(profile, name) {
      const agent = agents.get(name);
      if (!agent || agent.removed || agent.child.exitCode !== null) throw new Error(`no running agent ${name}`);
      if (options.liveExportFails) throw new Error("the running agent didn't answer the export");
      return run(profile.transcript.export!, agent.home);
    },
    async exportSaved(profile, _image, _name, home) {
      if (options.savedExportFails) throw new Error("the saved home couldn't be read");
      return run(profile.transcript.export!, home);
    },
    // Like docker rm -f: returns once the agent is gone.
    async remove(name) {
      const agent = agents.get(name);
      if (!agent || agent.removed) return;
      agent.removed = true;
      if (agent.child.exitCode !== null || agent.child.signalCode !== null) return;
      const gone = new Promise((done) => agent.child.once("close", done));
      agent.child.kill("SIGKILL");
      await gone;
    },
  } satisfies AgentHost & { started: string[] };
  return host;
}
