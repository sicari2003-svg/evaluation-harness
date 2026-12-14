// Trimming a transcript for graders. evalh knows no agent's format: it discovers the structure from
// the file itself (key paths, labels, ids, opaque data), protects the conversation it can find from
// texts in its own log, and shortens the rest. A trim file (rules) changes what is kept, for an
// evaluation or one grader. Without a budget the default logic runs in full; with one it stops as
// soon as the transcript fits.
import { existsSync, readFileSync } from "node:fs";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Scalar = null | boolean | number | string;
const DROP = Symbol("drop");
type Out = Json | typeof DROP;

export type TrimRule = { path: string; labels?: string[]; head?: number; tail?: number; why?: string };
export type TrimRules = { budget?: number; keep_whole?: TrimRule[]; cut?: TrimRule[]; drop?: TrimRule[]; notes?: string };
export type Kind = "empty" | "number" | "opaque" | "label" | "id" | "text";

/** What a cut value keeps by default: its first and last characters. */
export const HEAD = 200;
export const TAIL = 100;
const MARKER = 30; // about the length of " [... 12,345 chars cut ...] "
const ID = /^[A-Za-z0-9_\-:.+]{12,}$/;
const BLOB = /^[A-Za-z0-9+/=_\-]{256,}$/;
const isId = (text: string) => ID.test(text) && /\d/.test(text);
const norm = (text: string) => text.split(/\s+/).filter(Boolean).join(" ");
const chars = (value: Json) => JSON.stringify(value).length;
const n = (value: number) => value.toLocaleString("en-US");

/** Rules from a trim file, checked. Throws with every problem found. */
export function parseTrimRules(raw: unknown, where: string): TrimRules {
  const problems: string[] = [];
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${where}: must be a JSON object`);
  const rules = raw as Record<string, unknown>;
  for (const key of Object.keys(rules)) if (!["budget", "keep_whole", "cut", "drop", "notes"].includes(key)) problems.push(`unknown field "${key}" (known: budget, keep_whole, cut, drop, notes)`);
  if (rules.budget !== undefined && (!Number.isInteger(rules.budget) || (rules.budget as number) <= 0)) problems.push(`"budget" must be a whole number of characters`);
  if (rules.notes !== undefined && typeof rules.notes !== "string") problems.push(`"notes" must be text`);
  for (const list of ["keep_whole", "cut", "drop"] as const) {
    if (rules[list] === undefined) continue;
    if (!Array.isArray(rules[list])) {
      problems.push(`"${list}" must be a list of rules`);
      continue;
    }
    for (const [index, entry] of (rules[list] as unknown[]).entries()) {
      const rule = entry as Record<string, unknown>;
      const at = `${list}[${index}]`;
      const allowed = list === "cut" ? ["path", "labels", "head", "tail", "why"] : ["path", "labels", "why"];
      if (rule === null || typeof rule !== "object" || Array.isArray(rule)) {
        problems.push(`${at} must be an object`);
        continue;
      }
      for (const key of Object.keys(rule)) if (!allowed.includes(key)) problems.push(`${at}: unknown field "${key}" (known: ${allowed.join(", ")})`);
      if (typeof rule.path !== "string" || !rule.path.startsWith(".")) problems.push(`${at}: "path" must be a key path as the trim report prints it, like ".messages[].content"`);
      if (rule.labels !== undefined && (!Array.isArray(rule.labels) || !rule.labels.every((label) => typeof label === "string" && label.includes("="))))
        problems.push(`${at}: "labels" must be a list like ["role=tool"]`);
      for (const key of ["head", "tail"]) if (rule[key] !== undefined && (!Number.isInteger(rule[key]) || (rule[key] as number) < 0)) problems.push(`${at}: "${key}" must be a whole number of characters`);
      if (rule.why !== undefined && typeof rule.why !== "string") problems.push(`${at}: "why" must be text`);
    }
  }
  if (problems.length) throw new Error(`${where}: ${problems.join("; ")}`);
  return rules as TrimRules;
}

export function loadTrimRules(file: string): TrimRules {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`${file}: ${(error as Error).message}`);
  }
  return parseTrimRules(raw, file);
}

/** The texts evalh knows from a run's log: what it sent the agent, and the agent's reply at the end
 * of each turn. Used to find the conversation in the agent's transcript. */
export function logTexts(file: string): string[] {
  if (!existsSync(file)) return [];
  const texts: string[] = [];
  let current: string[] | undefined;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (/^\[\S+\] ── (user|agent) \([^)]*\) ──$/.test(line)) {
      if (current) texts.push(current.join("\n").trim());
      current = [];
    } else if (current && /^\[\d{4}-\d\d-\d\dT/.test(line)) {
      texts.push(current.join("\n").trim());
      current = undefined;
    } else if (current) current.push(line);
  }
  if (current) texts.push(current.join("\n").trim());
  return texts.filter((text) => text && text !== "(The agent stopped without writing a message.)");
}

/** labels: discovered label fields around the value, for grouping. fields: every short text field
 * around it (key=value), for the rules, which name fields themselves. */
type Visit = (path: string, labels: string[], value: Scalar, fields: string[]) => Out;

/** Rebuild a value, calling visit on every scalar. labels: the label fields (key=value) of the
 * value's own object and the object above it. Empty objects and lists are dropped. */
function walk(value: Json, visit: Visit, labelPaths: Set<string>, path = "", levels: string[][] = [], fieldLevels: string[][] = []): Out {
  if (Array.isArray(value)) {
    const out: Json[] = [];
    for (const item of value) {
      const kept = walk(item, visit, labelPaths, `${path}[]`, levels, fieldLevels);
      if (kept !== DROP) out.push(kept);
    }
    return out.length ? out : DROP;
  }
  if (value !== null && typeof value === "object") {
    const own = Object.entries(value)
      .filter(([key, item]) => typeof item === "string" && labelPaths.has(`${path}.${key}`))
      .map(([key, item]) => `${key}=${item}`);
    const fields = Object.entries(value)
      .filter(([, item]) => typeof item === "string" && item.length <= 64)
      .map(([key, item]) => `${key}=${item}`);
    // The top-level record's labels describe the whole record (a session, a file), not the values.
    const next = path === "" ? levels : [...levels, own].slice(-2);
    const nextFields = path === "" ? fieldLevels : [...fieldLevels, fields].slice(-2);
    const out: Record<string, Json> = {};
    for (const [key, item] of Object.entries(value)) {
      const kept = walk(item, visit, labelPaths, `${path}.${key}`, next, nextFields);
      if (kept !== DROP) out[key] = kept;
    }
    return Object.keys(out).length ? out : DROP;
  }
  return visit(path, levels.flat(), value, fieldLevels.flat());
}

/** JSON stored inside a string, if the string holds an object or a list. */
function innerJson(text: string): Json | undefined {
  if (text.length < 2 || (text[0] !== "{" && text[0] !== "[")) return undefined;
  try {
    const parsed = JSON.parse(text);
    return parsed !== null && typeof parsed === "object" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Apply drop to every scalar inside JSON stored in a string; the result stays a string. */
function insideString(text: string, drop: (value: Scalar) => boolean): string | typeof DROP {
  const inner = innerJson(text);
  if (inner === undefined) return text;
  let changed = false;
  const kept = walk(inner, (_path, _labels, value) => (drop(value) ? ((changed = true), DROP) : value), new Set());
  if (!changed) return text;
  return kept === DROP ? DROP : JSON.stringify(kept);
}

type PathStats = { count: number; empty: number; strings: number; ids: number; blobs: number; longest: number; chars: number; distinct: Set<string> };

function discover(records: Json[]) {
  const stats = new Map<string, PathStats>();
  for (const record of records)
    walk(record, (path, _labels, value) => {
      let s = stats.get(path);
      if (!s) stats.set(path, (s = { count: 0, empty: 0, strings: 0, ids: 0, blobs: 0, longest: 0, chars: 0, distinct: new Set() }));
      s.count++;
      if (value === null || value === "") s.empty++;
      else {
        s.chars += chars(value);
        if (typeof value === "string") {
          s.strings++;
          s.longest = Math.max(s.longest, value.length);
          if (isId(value)) s.ids++;
          if (BLOB.test(value)) s.blobs++;
          if (s.distinct.size <= 100) s.distinct.add(value);
        }
      }
      return value;
    }, new Set());
  const kinds = new Map<string, Kind>();
  for (const [path, s] of stats) {
    const filled = s.count - s.empty;
    const distinct = s.distinct.size;
    let kind: Kind;
    if (filled === 0) kind = "empty";
    else if (s.strings === 0) kind = "number";
    else if (s.blobs >= 0.9 * s.strings) kind = "opaque";
    else if (s.longest <= 64 && distinct <= 100 && distinct <= Math.max(1, Math.floor(filled / 2))) kind = "label";
    else if (s.ids >= 0.9 * s.strings) kind = "id";
    else kind = "text";
    kinds.set(path, kind);
  }
  return { stats, kinds };
}

const under = (path: string, target: string) => path === target || path.startsWith(`${target}.`) || path.startsWith(`${target}[`);
const matches = (rule: TrimRule, path: string, fields: string[]) => under(path, rule.path) && (rule.labels ?? []).every((label) => fields.includes(label));
const describe = (rule: TrimRule) => `${rule.path}${rule.labels?.length ? ` [${rule.labels.join(", ")}]` : ""}`;

function cutText(text: string, head: number, tail: number): string {
  if (text.length <= head + tail + MARKER) return text;
  return `${text.slice(0, head)} [... ${n(text.length - head - tail)} chars cut ...] ${tail ? text.slice(-tail) : ""}`;
}

export type TrimResult = {
  /** The trimmed transcript, as JSON lines. */
  output: string;
  /** The trim report, for people. */
  report: string;
  /** One line for the run log. */
  summary: string;
};

/** Trim a transcript (JSON lines; other lines are kept as text) for graders. */
export function trimTranscript(text: string, options: { rules?: TrimRules; rulesName?: string; anchors?: string[] } = {}): TrimResult {
  const rules = options.rules ?? {};
  // One turn's reply can join several of the agent's messages, so texts are found paragraph by paragraph.
  const paragraphs = (options.anchors ?? []).map((anchor) => anchor.split(/\n\s*\n/).map(norm).filter(Boolean)).filter((parts) => parts.length);
  const anchors = (options.anchors ?? []).map(norm).filter(Boolean);
  const lines = text.split("\n").filter((line) => line.trim());
  const parsed = lines.map((line): { record: Json; json: boolean } => {
    try {
      return { record: JSON.parse(line), json: true };
    } catch {
      return { record: line, json: false };
    }
  });
  let records = parsed.map((entry) => entry.record);
  const isJson = parsed.map((entry) => entry.json);
  const size = () => records.reduce<number>((total, record, index) => total + (isJson[index] ? chars(record) : String(record).length) + 1, 0);
  const each = (visit: Visit) => {
    const kept: Json[] = [];
    const json: boolean[] = [];
    records.forEach((record, index) => {
      const out = walk(record, visit, labelPaths);
      if (out !== DROP) {
        kept.push(out);
        json.push(isJson[index]);
      }
    });
    records = kept;
    isJson.splice(0, isJson.length, ...json);
  };

  const before = text.length;
  const stringsOf = (list: Json[]) => {
    const found: string[] = [];
    for (const record of list)
      walk(record, (_path, _labels, value) => {
        if (typeof value === "string") found.push(norm(value));
        return value;
      }, new Set());
    return found;
  };
  const rawStrings = paragraphs.length ? stringsOf(records) : [];
  const { stats, kinds } = discover(records);
  // Labels that never change don't tell values apart, so they don't group them.
  const labelPaths = new Set([...kinds].filter(([path, kind]) => kind === "label" && stats.get(path)!.distinct.size > 1).map(([path]) => path));
  const report: string[] = [];
  const total = [...stats.values()].reduce((sum, s) => sum + s.chars, 0) || 1;

  // The conversation: at each text path holding a text from evalh's log, the labels found on at
  // least half the values that carry them (role=user, role=assistant, ...).
  const keys = anchors.map((anchor) => anchor.slice(0, 300));
  const hits = new Map<string, number>();
  const seen = new Map<string, number>();
  if (keys.length)
    for (const record of records)
      walk(record, (path, labels, value) => {
        if (kinds.get(path) === "text" && typeof value === "string" && value.trim()) {
          const anchored = keys.some((key) => norm(value).includes(key));
          for (const label of labels) {
            const id = `${path}\u0000${label}`;
            seen.set(id, (seen.get(id) ?? 0) + 1);
            if (anchored) hits.set(id, (hits.get(id) ?? 0) + 1);
          }
        }
        return value;
      }, labelPaths);
  const protectedLabels = [...hits].filter(([id, count]) => count / seen.get(id)! >= 0.5).map(([id]) => id);
  const conversation = (path: string, labels: string[]) => labels.some((label) => protectedLabels.includes(`${path}\u0000${label}`));
  const keepWhole = (path: string, fields: string[]) => (rules.keep_whole ?? []).some((rule) => matches(rule, path, fields));
  const ruleCut = (path: string, fields: string[]) => (rules.cut ?? []).find((rule) => matches(rule, path, fields));
  const untouchable = (path: string, labels: string[], fields: string[]) => keepWhole(path, fields) || conversation(path, labels) || ruleCut(path, fields) !== undefined;

  // The trim file's rules always apply.
  const used = new Map<TrimRule, { values: number; removed: number }>();
  const count = (rule: TrimRule, removed: number) => {
    const entry = used.get(rule) ?? { values: 0, removed: 0 };
    entry.values++;
    entry.removed += removed;
    used.set(rule, entry);
  };
  each((path, _labels, value, fields) => {
    const keep = (rules.keep_whole ?? []).find((rule) => matches(rule, path, fields));
    if (keep) {
      count(keep, 0);
      return value;
    }
    const drop = (rules.drop ?? []).find((rule) => matches(rule, path, fields));
    if (drop) {
      count(drop, value === null ? 4 : chars(value));
      return DROP;
    }
    const cut = ruleCut(path, fields);
    if (cut && typeof value === "string") {
      const shorter = cutText(value, cut.head ?? HEAD, cut.tail ?? TAIL);
      count(cut, value.length - shorter.length);
      return shorter;
    }
    return value;
  });
  const afterRules = size();

  const budget = rules.budget;
  const fits = () => budget !== undefined && size() <= budget;
  const steps: string[] = [];
  const cutGroups: [string, number, number][] = [];
  let wholeGroups: [string, number, number][] = [];

  if (!fits()) {
    let opaque = 0;
    each((path, labels, value, fields) => {
      if (untouchable(path, labels, fields)) return value;
      if (value === null || value === "") return DROP;
      if (typeof value !== "string") return value;
      if (BLOB.test(value)) {
        opaque += value.length;
        return DROP;
      }
      const inner = insideString(value, (item) => typeof item === "string" && BLOB.test(item));
      if (inner !== value) opaque += value.length - (inner === DROP ? 0 : inner.length);
      return inner;
    });
    steps.push(`1. dropped empty values and opaque data (${n(opaque)} chars): ${n(size())}`);
  }

  if (!fits()) {
    const dropped = { id: 0, number: 0, repeat: 0 };
    const texts = new Set<string>();
    const result: Json[] = [];
    const json: boolean[] = [];
    records.forEach((record, index) => {
      texts.clear();
      const out = walk(record, (path, labels, value, fields) => {
        if (untouchable(path, labels, fields)) {
          if (typeof value === "string" && value.length >= 200) texts.add(value);
          return value;
        }
        const kind = kinds.get(path);
        if (kind === "id" || kind === "number") {
          dropped[kind] += value === null ? 4 : chars(value);
          return DROP;
        }
        if (typeof value !== "string") return value;
        const inner = insideString(value, (item) => typeof item !== "string" || isId(item));
        if (inner === DROP) {
          dropped.id += value.length;
          return DROP;
        }
        dropped.id += value.length - inner.length;
        if (inner.length >= 200) {
          if (texts.has(inner)) {
            dropped.repeat += inner.length;
            return DROP;
          }
          texts.add(inner);
        }
        return inner;
      }, labelPaths);
      if (out !== DROP) {
        result.push(out);
        json.push(isJson[index]);
      }
    });
    records = result;
    isJson.splice(0, isJson.length, ...json);
    steps.push(`2. dropped ids (${n(dropped.id)} chars), numbers (${n(dropped.number)}) and repeated text (${n(dropped.repeat)}): ${n(size())}`);
  }

  if (!fits()) {
    // Text values grouped by path and labels; the biggest groups are cut first.
    const groups = new Map<string, number[]>();
    for (const record of records)
      walk(record, (path, labels, value, fields) => {
        if (kinds.get(path) === "text" && typeof value === "string" && !untouchable(path, labels, fields)) {
          const group = `${path}${labels.length ? ` [${labels.join(", ")}]` : ""}`;
          const lengths = groups.get(group);
          if (lengths) lengths.push(value.length);
          else groups.set(group, [value.length]);
        }
        return value;
      }, labelPaths);
    const floor = HEAD + TAIL + MARKER;
    const ordered = [...groups].sort((a, b) => b[1].reduce((x, y) => x + y, 0) - a[1].reduce((x, y) => x + y, 0));
    const chosen = new Set<string>();
    let predicted = size();
    for (const [group, lengths] of ordered) {
      if (budget !== undefined && predicted <= budget) break;
      const saved = lengths.reduce((sum, length) => sum + Math.max(0, length - floor), 0);
      if (saved <= 0) continue;
      chosen.add(group);
      predicted -= saved;
      cutGroups.push([group, lengths.reduce((x, y) => x + y, 0), lengths.length]);
    }
    wholeGroups = ordered.filter(([group]) => !chosen.has(group)).slice(0, 10).map(([group, lengths]) => [group, lengths.reduce((x, y) => x + y, 0), lengths.length]);
    each((path, labels, value, fields) => {
      if (typeof value !== "string" || kinds.get(path) !== "text" || untouchable(path, labels, fields)) return value;
      return chosen.has(`${path}${labels.length ? ` [${labels.join(", ")}]` : ""}`) ? cutText(value, HEAD, TAIL) : value;
    });
    steps.push(`3. cut ${chosen.size} of ${groups.size} text groups to their first ${HEAD} and last ${TAIL} chars, biggest first: ${n(size())}`);
  }

  const output = records.map((record, index) => (isJson[index] ? JSON.stringify(record) : String(record))).join("\n") + (records.length ? "\n" : "");
  const after = output.length;

  // The conversation check: every text from evalh's log that the agent stored is still there in
  // full. A paragraph the agent never stored (a notice added to its reply, say) is only counted.
  const strings = paragraphs.length ? stringsOf(records) : [];
  const has = (list: string[], part: string) => list.some((value) => value.includes(part));
  let unstored = 0;
  const whole = paragraphs.filter((parts) => {
    const stored = parts.filter((part) => has(rawStrings, part));
    unstored += parts.length - stored.length;
    return stored.every((part) => has(strings, part));
  }).length;
  const check = paragraphs.length
    ? `${whole} of ${paragraphs.length} texts from evalh's log whole${unstored ? ` (${unstored} paragraph${unstored === 1 ? "" : "s"} of them never stored in the agent's transcript)` : ""}`
    : "no texts from evalh's log to check against";

  report.push(`Transcript: ${n(before)} chars -> ${n(after)} chars (${Math.round((100 * after) / Math.max(1, before))}%)`);
  report.push(`Rules: ${options.rulesName ?? "none (the default logic)"}`);
  report.push(
    budget === undefined
      ? "Budget: none (the default logic runs in full)"
      : after <= budget
        ? `Budget: ${n(budget)} chars, met`
        : `Budget: ${n(budget)} chars, over by ${n(after - budget)} (what is kept whole is larger)`,
  );
  report.push(`Conversation check: ${check}`);
  report.push("", "Discovered key paths, by share of the file (smaller ones left out):", "   share  kind    values   longest  path");
  const shown = [...stats].sort((a, b) => b[1].chars - a[1].chars);
  for (const [path, s] of shown.filter(([, s]) => s.chars / total >= 0.001))
    report.push(`  ${((100 * s.chars) / total).toFixed(1).padStart(5)}%  ${kinds.get(path)!.padEnd(6)}  ${n(s.count).padStart(6)}  ${n(s.longest).padStart(8)}  ${path}`);
  const hidden = shown.filter(([, s]) => s.chars / total < 0.001).length;
  if (hidden) report.push(`  (${hidden} more paths under 0.1% each)`);
  const labelNames = [...labelPaths].map((path) => `${path} (${stats.get(path)!.distinct.size} values)`);
  report.push("", `Labels (short fields that group the values next to them): ${labelNames.join(", ") || "none"}`);
  report.push(
    `Conversation (learned from evalh's log, never cut by the default logic): ${protectedLabels.map((id) => id.replace("\u0000", " [") + "]").join(", ") || (anchors.length ? "not found" : "no log texts, so nothing is protected")}`,
  );
  if (rules.notes) report.push("", `Notes: ${rules.notes}`);
  const ruleLines: string[] = [];
  for (const list of ["keep_whole", "drop", "cut"] as const)
    for (const rule of rules[list] ?? []) {
      const use = used.get(rule);
      const how = list === "cut" ? ` to ${rule.head ?? HEAD}+${rule.tail ?? TAIL}` : "";
      ruleLines.push(
        use
          ? `  ${list}${how} ${describe(rule)}: ${n(use.values)} values${list === "keep_whole" ? "" : `, ${n(use.removed)} chars removed`}${rule.why ? `  (${rule.why})` : ""}`
          : `  WARNING: ${list} ${describe(rule)} matched nothing`,
      );
    }
  if (ruleLines.length) report.push("", `Rules (${n(before - afterRules)} chars removed):`, ...ruleLines);
  report.push("", steps.length ? "Default logic:" : "Default logic: not needed, the transcript fits the budget", ...steps.map((step) => `  ${step}`));
  if (cutGroups.length) {
    report.push("", "Groups cut:");
    for (const [group, length, values] of cutGroups) report.push(`  ${n(length).padStart(10)} chars  ${n(values).padStart(5)} values  ${group}`);
  }
  if (wholeGroups.length) {
    report.push("", "Largest groups kept whole:");
    for (const [group, length, values] of wholeGroups) report.push(`  ${n(length).padStart(10)} chars  ${n(values).padStart(5)} values  ${group}`);
  }
  const warnings = ruleLines.filter((line) => line.includes("WARNING")).length;
  return {
    output,
    report: report.join("\n") + "\n",
    summary: `transcript trimmed: ${n(before)} -> ${n(after)} chars; conversation check: ${check}${warnings ? `; ${warnings} rule(s) matched nothing` : ""}`,
  };
}
