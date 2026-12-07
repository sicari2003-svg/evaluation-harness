# evalh

An evaluation harness for AI agents. It runs an evaluation against an agent in a Docker
container, talks to the agent over [ACP](https://agentclientprotocol.com) (Agent Client
Protocol), lets a guide model play the user (or you), then runs the evaluation's own graders.

- **Any ACP agent.** The harness speaks one protocol. Each agent has a profile in `agents/`.
- **Your agent as it runs in production.** A local Dockerfile builds on the agent's base image.
- **Your graders.** A grader is any command. The harness gives it the run folder and two model callers (`evalh llm`, `evalh decide`).
- **Subscriptions and API keys.** Model calls go through [pi-ai](https://www.npmjs.com/package/@earendil-works/pi-ai), which supports OAuth logins and API keys.

Status: early. Pi is the only agent profile so far.

## Install

Needs Node 22.18+ and Docker with Compose v2.

```bash
git clone <this repo> evalh && cd evalh
npm install        # also builds into dist/
npm link           # puts `evalh` on your PATH
```

## Setup

`~/.config/evalh/config.json`:

```json
{
  "home": "~/evals",
  "guide_model": "openai/gpt-6.2-sol",
  "guide_reasoning": "medium",
  "logins": "~/.config/evalh/auth.json",
  "keys": { "openai": "~/secrets/openai.key", "typesafe": "~/secrets/typesafe.key" },
  "agent_logins": { "pi": "~/secrets/pi-eval-auth.json" }
}
```

| Setting | Meaning |
|---|---|
| `home` | Your evaluations: `<home>/<eval>/`, runs in `<home>/runs/`, local agent setups in `<home>/agents/<name>/` |
| `guide_model`, `guide_reasoning` | The model that plays the user (`provider/model`, as pi-ai names it) |
| `logins` | The harness's own OAuth logins (guide, graders). `evalh login <provider>` writes here. |
| `keys` | API key files by pi-ai provider id. Never written to. |
| `agent_logins` | Each agent's **eval** login, copied into its container for each run. Use a separate login, not your production one: OAuth refreshes rewrite it. `evalh login <provider> --agent pi` creates it. |

Runs that use an OAuth login run one at a time (a refresh in one run would invalidate the
token in another). Runs with API keys can run in parallel.

## An evaluation

```
<home>/value-screen/
  evaluation.json
  prompt.md        the opening request
  steps.md         the guide's step sheet
  graders/         your grader scripts
```

```json
{
  "agent": "pi",
  "prompt": "prompt.md",
  "guide": true,
  "steps": "steps.md",
  "model": "openai-codex/gpt-5.5",
  "graders": [
    { "name": "checklist", "command": "python3 graders/checklist.py" }
  ]
}
```

| Field | Meaning |
|---|---|
| `agent` | Agent profile in `agents/` |
| `prompt` | File with the opening request |
| `guide` | `true` (default): the guide model plays the user, following `steps`. `false`: you do. |
| `steps` | The step sheet for the guide. The general guide prompt is `prompts/guide.md`. |
| `model` | The agent's model, as the agent names it. Set over ACP. Optional. |
| `graders` | Commands run after the conversation ends with done |

`evalh new <eval>` creates the folder; `evalh validate <eval>` checks it.

### Graders

A grader is a shell command run from the evaluation folder with:

| Variable | |
|---|---|
| `RUN_DIR` | The run folder (the agent's transcript is in `agent-session/`, its files in `workspace/`) |
| `EVAL_DIR` | The evaluation folder |
| `GRADE_DIR` | The grader's own folder for any files it writes |

Its stdout is saved as `grades/<name>/output.txt` and stderr as `grades/<name>/log.txt`. What
it outputs and how it scores are up to the evaluation. Graders run on the host. A grader that
runs code the agent wrote should start its own container for it.

For model calls, graders can use:

```bash
evalh llm --model openai/gpt-6.2-sol --system rubric.md --input "$RUN_DIR/agent-session/..."
evalh decide --model typesafe/jev-latest --questions questions.json --input state.json
```

`llm` prints the model's text; with `--json` it prints `{"text": ..., "usage": {"input": ..., "output": ...}}`.
`--reasoning` sets the thinking level (for example `medium` or `high`). The input can also be piped in.
There is no structured-output mode: ask for JSON in the prompt and check what comes back.

`decide` takes pi-ai's question format, for example
`{"q1": {"type": "bool", "instructions": "Did the agent ask about X?", "criteria": {"true": "yes", "false": "no"}}}`.

## Running

```bash
evalh run value-screen                    # guide plays the user
evalh run value-screen --human            # you play the user
evalh run value-screen --repeat 3 --detach --label new-prompt
evalh status                              # unfinished runs
evalh answer value-screen/latest          # a paused detached run: Enter (continue)
evalh show value-screen/2026-12-05_1432 value-screen/2026-12-05_1510_new-prompt-1
```

A run pauses when the agent reports an error (for example a usage limit), and asks whether to
send "Pick up where you left off.", another message, or stop.

### Run folder

```
<home>/runs/<eval>/<date>_<time>[_label][-n]/
  run.json           settings, versions, image id, ACP capabilities
  status.json        queued / building / waiting / running / paused / grading / done / stopped / error
  log.txt            what happened
  events.jsonl       every ACP message
  settings/          copies of the prompt, step sheet, guide prompt, local agent setup
  workspace/         the agent's files
  agent-session/     the agent's own transcript
  grades/<name>/     output.txt, log.txt, and any files the grader wrote
```

## Agents

`agents/<name>/` in this repo holds what the harness relies on:

- `profile.json`: the start command (ACP over stdin/stdout), pinned versions, where the agent works, where it saves sessions, and where it reads its login;
- `Dockerfile`: a base image that installs the agent.

Your production setup (system prompt, AGENTS.md, extensions, extra tools) goes in a local
`<home>/agents/<name>/Dockerfile` that starts with:

```dockerfile
ARG BASE
FROM ${BASE}
```

### Pi

Pi has no built-in ACP mode, so `agents/pi/adapter/` is a small adapter that drives Pi's RPC
mode. Pi starts through its normal CLI, so `~/.pi/agent/SYSTEM.md`, AGENTS.md and extensions in
the image work as in production. Extra Pi arguments can be set in the local Dockerfile with
`ENV PI_ARGS='["--system-prompt", "/opt/prompt.md"]'`.

## Development

```bash
npm run build
npm test      # no Docker or model calls: uses a fake ACP agent
```

## License

MIT
