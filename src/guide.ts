// The guide: a model that plays the user, following the general guide prompt and the
// eval's step sheet. Each call sends the instructions and the whole conversation again.
import type { Models } from "@earendil-works/pi-ai";
import { llm } from "./models.ts";

export type GuideAnswer = { action: "reply" | "done"; message: string; note: string };
export type Exchange = { from: "agent" | "user"; text: string; note?: string };

export function guideInstructions(general: string, steps: string, opening: string) {
  return `${general.trim()}\n\n${steps.trim()}\n\n## The user's opening request (already sent to the agent)\n\n${opening.trim()}\n`;
}

function transcript(history: Exchange[]) {
  const parts = history.map((exchange) =>
    exchange.from === "agent"
      ? `<agent>\n${exchange.text}\n</agent>`
      : `<you${exchange.note ? ` note="${exchange.note.replace(/"/g, "'")}"` : ""}>\n${exchange.text}\n</you>`,
  );
  return `The conversation so far. "you" is the user you play; the last message is the agent's latest.\n\n${parts.join("\n\n")}\n\nAnswer with the JSON object only.`;
}

export function parseAnswer(text: string): GuideAnswer {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error(`the guide didn't answer with JSON: ${text.slice(0, 300)}`);
  const answer = JSON.parse(text.slice(start, end + 1));
  if (answer.action !== "reply" && answer.action !== "done") throw new Error(`the guide's action must be reply or done, not ${JSON.stringify(answer.action)}`);
  if (answer.action === "reply" && (typeof answer.message !== "string" || !answer.message.trim())) throw new Error("the guide replied with an empty message");
  return { action: answer.action, message: String(answer.message ?? ""), note: String(answer.note ?? "") };
}

/** Ask the guide for its next answer. A malformed answer gets one retry. */
export async function askGuide(models: Models, model: string, reasoning: string | undefined, instructions: string, history: Exchange[]) {
  const input = transcript(history);
  try {
    return parseAnswer((await llm(models, model, instructions, input, reasoning)).text);
  } catch (error) {
    if (!(error instanceof SyntaxError) && !String((error as Error).message).startsWith("the guide")) throw error;
    return parseAnswer((await llm(models, model, instructions, `${input}\n\nYour last answer couldn't be read (${(error as Error).message}). Answer again with only the JSON object.`, reasoning)).text);
  }
}
