// The agent runtime: everything about the agent except the conversation. It builds the image,
// prepares the agent home, starts the agent, opens its ACP session with the model set; at the end
// it exports the transcript, stops the agent and cleans up the home, always in that order.
// Where the agent runs is behind a seam (AgentHost): Docker in production, a local process in tests.
import type { ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import { Agent, modelOption, optionValues } from "./acp.ts";
import type { Profile } from "./agent.ts";
import type { Config } from "./config.ts";
import { planLogins, prepareHome, type AgentHome } from "./home.ts";
import type { LockInfo } from "./lock.ts";

/** Where the agent runs. Each operation is one plain step; the order and fallbacks are the runtime's. */
export type AgentHost = {
  /** Build the agent's image (base, and the local Dockerfile on top). */
  build(profile: Profile, onOutput: (text: string) => void): Promise<{ image: string; id: string }>;
  /** Start the agent's process, with ACP on its stdin/stdout, the agent home and workspace in place
   *  and the environment variables set, on the given network if there is one. */
  start(profile: Profile, image: string, name: string, place: { workspace: string; home: string; env: Record<string, string>; network?: string }): ChildProcess;
  /** Run the profile's export command in the running agent; resolves with its output. */
  exportLive(profile: Profile, name: string): Promise<string>;
  /** Run the profile's export command on the saved agent home, once the agent is gone. */
  exportSaved(profile: Profile, image: string, name: string, home: string): Promise<string>;
  /** Remove the agent at once, whatever it is doing. Harmless if it's already gone. */
  remove(name: string): Promise<void>;
};

export type AgentRuntimeOptions = {
  config: Config;
  profile: Profile;
  /** "provider/model", or none for the agent's own default. */
  model?: string;
  /** A name for the agent, unique while it runs (the container's name). */
  name: string;
  /** Who holds the OAuth logins while this agent runs, for anyone waiting on them. */
  holder: string;
  /** The folder the agent works in. */
  workspace: string;
  /** Where the agent's transcript and its own transcript files are kept. */
  sessionDir: string;
  /** Where every ACP message is recorded. */
  events?: string;
  /** Lines for the log only: the agent's stderr, build output. */
  log: (text: string) => void;
  /** Notes for whoever watches, such as a missing login or where the model was set. */
  notify: (text: string) => void;
  /** Called once if another run holds an OAuth login this agent needs. */
  onWait?: (held: LockInfo) => void;
  /** Services the agent needs, started right before it. Whoever made them ends them, after end(). */
  services?: { start(): Promise<void>; network: string; agentEnv: Record<string, string> };
  host: AgentHost;
};

export type Started = {
  image: string;
  imageId: string;
  capabilities: Pick<Awaited<ReturnType<Agent["initialize"]>>, "protocolVersion" | "agentInfo" | "agentCapabilities">;
};

/** What end() did: where the transcript came from (or why there is none), and cleanup notes.
 *  transcript is absent when the profile has no export command or the agent never started. */
export type EndReport = {
  transcript?: { from: "the running agent" | "the saved agent home"; lines: number } | { problem: string };
  notes: string[];
};

const lines = (text: string) => (text ? text.split("\n").length : 0);

export class AgentRuntime {
  private options: AgentRuntimeOptions;
  private image = "";
  private home?: AgentHome;
  private agent?: Agent;
  private sessionId?: string;
  private ended = false;
  private stopped = false;

  constructor(options: AgentRuntimeOptions) {
    this.options = options;
  }

  /** Build, prepare the agent home, start the agent and open its session with the model set.
   *  Throws on any problem; end() still cleans up whatever was started. */
  async start(): Promise<Started> {
    const { config, profile, model, host, log, notify } = this.options;
    const notStopped = () => {
      if (this.stopped) throw new Error("stopped before the agent started");
    };
    notStopped();
    const built = await host.build(profile, (text) => log(`docker: ${text.trim()}`));
    this.image = built.image;
    const missing = planLogins(config, profile, model).missing;
    if (missing) notify(`Note: ${missing}. Starting anyway, in case the agent has a login of its own.`);
    this.home = await prepareHome(config, profile, model, this.options.holder, this.options.onWait);
    const home = this.home;
    // Waiting for an OAuth login can take long: a stop may have come meanwhile.
    notStopped();
    // Only now, so that no services sit idle while the image builds or another run has the login.
    const services = this.options.services;
    await services?.start();
    notStopped();
    const child = host.start(profile, this.image, this.options.name, { workspace: this.options.workspace, home: home.dir, env: { ...services?.agentEnv, ...home.env }, network: services?.network });
    this.agent = new Agent(child, { events: this.options.events, stderr: (text) => log(`agent: ${text.trimEnd()}`) });
    const init = await this.agent.initialize();
    const session = await this.agent.newSession(profile.container.workspace);
    this.sessionId = session.sessionId;
    home.markStarted();
    if (model) {
      // Over ACP when the agent offers it (this also checks the model exists). With the model already
      // in the config file, a model the agent doesn't list over ACP is only noted.
      const option = modelOption(session.configOptions);
      const value = home.acpModel!;
      if (option && (!home.modelInFile || optionValues(option).includes(value))) await this.agent.setModel(session.sessionId, session.configOptions, value);
      else if (option) notify(`Note: ${profile.name} doesn't list ${value} over ACP (current: ${option.currentValue}); the model is set in its config file.`);
      else if (!home.modelInFile) throw new Error(`agent ${profile.name} offers no model choice over ACP and its profile has no "model" config rule, so it can't run with model ${model}`);
    }
    return { image: this.image, imageId: built.id, capabilities: { protocolVersion: init.protocolVersion, agentInfo: init.agentInfo, agentCapabilities: init.agentCapabilities } };
  }

  /** One turn of the conversation: send a message, wait for the agent's reply. */
  turn(text: string, show?: (update: SessionUpdate) => void) {
    if (!this.agent || !this.sessionId) throw new Error("the agent hasn't started");
    return this.agent.turn(this.sessionId, text, show);
  }

  /** Stop the agent at once (a Stop): a turn in progress ends with an error. end() still follows. */
  async stop() {
    this.stopped = true;
    await this.options.host.remove(this.options.name).catch(() => {});
  }

  /** Export the transcript, stop the agent, keep its transcript files and clean up its home, in
   *  that order. Safe after a stop or a failed start; a second call does nothing. */
  async end(): Promise<EndReport> {
    if (this.ended) return { notes: [] };
    this.ended = true;
    const { profile, host, name, sessionDir } = this.options;
    const exporting = this.agent && profile.transcript.export;
    let transcript: EndReport["transcript"];
    let text: string | undefined;
    let liveProblem = "";
    if (exporting) {
      try {
        text = await host.exportLive(profile, name);
        transcript = { from: "the running agent", lines: lines(text) };
      } catch (error) {
        liveProblem = (error as Error).message;
      }
    }
    // Stop the agent before its files are kept, so nothing it started changes them.
    await this.agent?.close().catch(() => {});
    await host.remove(name).catch(() => {});
    // The agent is gone (a stop, a crash): export from its saved home, before the home is cleaned up.
    if (exporting && text === undefined) {
      try {
        text = await host.exportSaved(profile, this.image, `${name}-export`, this.home!.dir);
        transcript = { from: "the saved agent home", lines: lines(text) };
      } catch (error) {
        transcript = { problem: `from the running agent: ${liveProblem}; from the saved agent home: ${(error as Error).message}` };
      }
    }
    if (text !== undefined) writeFileSync(join(sessionDir, "transcript.jsonl"), text ? text + "\n" : "");
    const notes = (await this.home?.finish(sessionDir).catch((error) => [`agent home cleanup failed: ${error.message}`])) ?? [];
    return { transcript, notes };
  }
}
