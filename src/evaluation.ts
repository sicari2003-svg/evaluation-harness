// An evaluation is a folder with evaluation.json. Its fields are fixed for every run.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type Grader = { name: string; command: string };

export type Evaluation = {
  name: string;
  dir: string;
  /** Agent profile name, e.g. "pi". */
  agent: string;
  /** The opening request sent to the agent (file in the eval folder). */
  prompt: string;
  /** true: a guide model plays the user, following the step sheet. */
  guide: boolean;
  /** Step sheet for the guide (file in the eval folder). */
  steps?: string;
  /** The agent's model, as the agent names it. Set through ACP. */
  model?: string;
  graders: Grader[];
};

const KNOWN = new Set(["agent", "prompt", "guide", "steps", "model", "graders"]);
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Load an evaluation. Returns it with every problem found, so validate can list them all. */
export function loadEvaluation(home: string, name: string): { evaluation?: Evaluation; problems: string[] } {
  const dir = join(home, name);
  const file = join(dir, "evaluation.json");
  if (!NAME.test(name) || name === "runs" || name === "agents") return { problems: [`"${name}" is not an evaluation name`] };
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

  const graders: Grader[] = [];
  if (raw.graders !== undefined && !Array.isArray(raw.graders)) problems.push(`"graders" must be a list`);
  for (const [index, entry] of ((Array.isArray(raw.graders) ? raw.graders : []) as unknown[]).entries()) {
    const grader = entry as Partial<Grader>;
    if (typeof grader?.name !== "string" || !NAME.test(grader.name)) problems.push(`graders[${index}]: "name" must be a simple name (letters, digits, . _ -)`);
    else if (graders.some((other) => other.name === grader.name)) problems.push(`graders[${index}]: name "${grader.name}" is used twice`);
    if (typeof grader?.command !== "string" || !grader.command.trim()) problems.push(`graders[${index}]: "command" is required`);
    if (typeof grader?.name === "string" && typeof grader?.command === "string") graders.push({ name: grader.name, command: grader.command });
  }

  if (problems.length || !agent || !prompt) return { problems };
  return { evaluation: { name, dir, agent, prompt, guide: guide as boolean, steps, model, graders }, problems };
}

export function listEvaluations(home: string): string[] {
  if (!existsSync(home)) return [];
  return readdirSync(home, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(home, entry.name, "evaluation.json")))
    .map((entry) => entry.name)
    .sort();
}
