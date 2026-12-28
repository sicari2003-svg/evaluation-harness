// An evaluation is a folder with evaluation.json. Its fields are fixed for every run.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadServices, servicesDir } from "./services.ts";
import { loadTrimRules } from "./trim.ts";

/** trim: a trim file (in the eval folder) for this grader, instead of the evaluation's. */
export type Grader = { name: string; command: string; trim?: string };

export type Evaluation = {
  name: string;
  dir: string;
  /** Agent profile name, e.g. "hermes". */
  agent: string;
  /** The opening request sent to the agent (file in the eval folder). */
  prompt: string;
  /** true: a guide model plays the user, following the step sheet. */
  guide: boolean;
  /** Step sheet for the guide (file in the eval folder). */
  steps?: string;
  /** The agent's model, as the agent names it. Set through ACP. */
  model?: string;
  /** The guide's model and reasoning, when this evaluation needs its own (else the config's). */
  guideModel?: string;
  guideReasoning?: string;
  /** Trim file (in the eval folder) for every grader without its own. None: the default logic. */
  trim?: string;
  /** Services the agent needs, by their folder names in <home>/services/. */
  services: string[];
  graders: Grader[];
};

const KNOWN = new Set(["agent", "prompt", "guide", "steps", "model", "guide_model", "guide_reasoning", "trim", "services", "graders"]);
const GRADER_KEYS = new Set(["name", "command", "trim"]);
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Where a home keeps its evaluations: <home>/evaluations/<name>/. */
export const evaluationsDir = (home: string) => join(home, "evaluations");

/** Load an evaluation. Returns it with every problem found, so validate can list them all.
 *  forGrading: its services aren't checked, since grading uses the copies saved with the run. */
export function loadEvaluation(home: string, name: string, { forGrading = false } = {}): { evaluation?: Evaluation; problems: string[] } {
  const dir = join(evaluationsDir(home), name);
  const file = join(dir, "evaluation.json");
  if (!NAME.test(name)) return { problems: [`"${name}" is not an evaluation name`] };
  if (!existsSync(file)) return { problems: [`No ${file}`] };
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    return { problems: [`${file} is not valid JSON: ${(error as Error).message}`] };
  }
  const problems: string[] = [];
  for (const key of Object.keys(raw)) if (!KNOWN.has(key)) problems.push(`unknown field "${key}" (known: ${[...KNOWN].join(", ")})`);
  const text = (key: string, required: boolean) => {
    const value = raw[key];
    if (value === undefined) {
      if (required) problems.push(`"${key}" is required`);
      return undefined;
    }
    if (typeof value !== "string" || !value.trim()) {
      problems.push(`"${key}" must be a non-empty string`);
      return undefined;
    }
    return value;
  };
  const fileIn = (key: string, required: boolean) => {
    const value = text(key, required);
    if (value && !existsSync(join(dir, value))) problems.push(`"${key}": no file ${join(dir, value)}`);
    return value;
  };

  const agent = text("agent", true);
  const prompt = fileIn("prompt", true);
  const guide = raw.guide ?? true;
  if (typeof guide !== "boolean") problems.push(`"guide" must be true or false`);
  const steps = fileIn("steps", guide === true);
  const model = text("model", false);
  const guideModel = text("guide_model", false);
  const guideReasoning = text("guide_reasoning", false);
  const trimFile = (value: unknown, where: string) => {
    if (value === undefined) return undefined;
    if (typeof value !== "string" || !value.trim()) {
      problems.push(`${where} must be a file name`);
      return undefined;
    }
    try {
      loadTrimRules(join(dir, value));
    } catch (error) {
      problems.push(`${where}: ${existsSync(join(dir, value)) ? (error as Error).message : `no file ${join(dir, value)}`}`);
    }
    return value;
  };
  const trim = trimFile(raw.trim, `"trim"`);

  const services = (raw.services ?? []) as string[];
  if (!Array.isArray(services) || services.some((service) => typeof service !== "string")) problems.push(`"services" must be a list of service names`);
  else if (new Set(services).size < services.length) problems.push(`"services" lists the same service twice`);
  else if (!forGrading) problems.push(...loadServices(servicesDir(home), services).problems);

  const graders: Grader[] = [];
  if (raw.graders !== undefined && !Array.isArray(raw.graders)) problems.push(`"graders" must be a list`);
  for (const [index, entry] of ((Array.isArray(raw.graders) ? raw.graders : []) as unknown[]).entries()) {
    const grader = entry as Partial<Grader>;
    for (const key of Object.keys(grader ?? {})) if (!GRADER_KEYS.has(key)) problems.push(`graders[${index}]: unknown field "${key}" (known: ${[...GRADER_KEYS].join(", ")})`);
    const graderTrim = trimFile(grader?.trim, `graders[${index}].trim`);
    if (typeof grader?.name !== "string" || !NAME.test(grader.name)) problems.push(`graders[${index}]: "name" must be a simple name (letters, digits, . _ -)`);
    else if (graders.some((other) => other.name === grader.name)) problems.push(`graders[${index}]: name "${grader.name}" is used twice`);
    if (typeof grader?.command !== "string" || !grader.command.trim()) problems.push(`graders[${index}]: "command" is required`);
    if (typeof grader?.name === "string" && typeof grader?.command === "string") graders.push({ name: grader.name, command: grader.command, trim: graderTrim });
  }

  if (problems.length || !agent || !prompt) return { problems };
  return { evaluation: { name, dir, agent, prompt, guide: guide as boolean, steps, model, guideModel, guideReasoning, trim, services, graders }, problems };
}

export function listEvaluations(home: string): string[] {
  const dir = evaluationsDir(home);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(dir, entry.name, "evaluation.json")))
    .map((entry) => entry.name)
    .sort();
}
