# evalh

An evaluation harness for AI agents. It runs an evaluation against an agent in a Docker
container, talks to the agent over [ACP](https://agentclientprotocol.com) (Agent Client
Protocol), lets a guide model play the user (or you), then runs the evaluation's own graders.

- **Any ACP agent.** The harness speaks one protocol. Each agent has a profile in `agents/`.
- **Your agent as it runs in production.** A local Dockerfile builds on the agent's base image.
- **Your graders.** A grader is any command. The harness gives it the run folder and two model callers (`evalh llm`, `evalh decide`).
- **Subscriptions and API keys.** Model calls go through [pi-ai](https://www.npmjs.com/package/@earendil-works/pi-ai), which supports OAuth logins and API keys.

Status: early. Hermes is the only agent profile maintained.

## Install

Needs Node 22.18+ and Docker with Compose v2.

evalh installs into its home folder, `~/.evalh`: the program in `~/.evalh/harness`, and
everything that is yours around it.

```bash
git clone <this repo> ~/.evalh/harness && cd ~/.evalh/harness
npm install        # also builds into dist/
npm link           # puts `evalh` on your PATH
```

To update: `git pull && npm install` in `~/.evalh/harness`. Your own files are outside the clone,
so git never touches them.

## Setup

Everything that is yours lives in the evalh home, `~/.evalh` (set `EVALH_HOME` to use another
folder, as the tests do). Everything general, that any evalh user needs, is in the harness. Every
evalh command first creates the home, its folders, and any missing file from `templates/`, and
never overwrites anything that's there:

```
~/.evalh/
  config.json       your defaults: the guide model
  .env              API keys (OPENAI_API_KEY=...), readable only by you
  auth.json         OAuth logins: evalh login <provider>
  .gitignore        keeps secrets, runs/, cache/ and harness/ out of git, if you make the home a repo
  agents/<name>/    your agent setup: local Dockerfile, template home
  services/<name>/  services your evaluations need, such as Postgres (compose files)
  evaluations/      your evaluations
  system-prompts/   your system prompt versions, e.g. system-prompts/<agent>/<date>.md
  runs/             run folders
  cache/            each run's agent home while it runs, and the service data that old runs are graded again on
  harness/          evalh itself: agent profiles, the guide prompt (guide.md), the code
```

`config.json`:

```json
{
  "guide_model": "openai/gpt-6.2-sol",
  "guide_reasoning": "medium"
}
```

| File | Meaning |
|---|---|
| `config.json` | `guide_model`, `guide_reasoning`: the model that plays the user (`provider/model`, as pi-ai names it). An evaluation can set its own. |
| `.env` | API keys, one `NAME=value` per line: `<PROVIDER>_API_KEY` (Google: `GEMINI_API_KEY`). Never written to, and only read from this file, never from evalh's own environment. Agents get them as environment variables. For the guide and graders a key here wins over a stored login, so the store's OAuth logins go to the agents. |
| `auth.json` | The login store, shared by the guide, the graders and the agents. `evalh login <provider>` writes here. Use eval logins, not your production ones: OAuth refreshes rewrite them. |

evalh refuses to run if `.env` or `auth.json` can be read by other users.

Runs that use an OAuth login run one at a time (a refresh in one run would invalidate the
token in another). Runs with API keys can run in parallel.

## An evaluation

```
<home>/evaluations/value-screen/
  evaluation.json
  prompt.md        the opening request
  steps.md         the guide's step sheet
  graders/         your grader scripts
```

```json
{
  "agent": "hermes",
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
| `guide_model`, `guide_reasoning` | Optional: the guide's model for this evaluation, when it needs its own (else `config.json`'s) |
| `guide` | `true` (default): the guide model plays the user, following `steps`. `false`: you do. |
| `steps` | The step sheet for the guide. The general guide prompt is `guide.md` in the harness. |
| `model` | The agent's model as `provider/model`, with pi-ai's provider name (`openai-codex/gpt-6.1-sol`). The agent's profile translates the provider into the agent's own name. Optional. |
| `services` | Optional: services the agent needs, by their folder names in `<home>/services/` (see below) |
| `graders` | Commands run after the conversation ends with done |

`evalh new <eval>` creates the folder; `evalh validate <eval>` checks it.

### Services

An agent that needs something running beside it, such as a database, gets it as a service: a compose
file in `<home>/services/<name>/compose.yaml`, listed in the evaluation as `"services": ["postgres"]`.

```yaml
services:
  postgres:
    image: postgres:18
    # As you, so that the run folder's files are yours: readable for grading again, and deletable.
    user: "${EVALH_UID}:${EVALH_GID}"
    environment:
      POSTGRES_USER: agent
      POSTGRES_PASSWORD: agent
      POSTGRES_DB: app
    volumes:
      - ${EVALH_DATA}:/var/lib/postgresql
    healthcheck:
      # Over TCP: while it sets itself up, Postgres only answers on its socket.
      test: ["CMD", "pg_isready", "-h", "127.0.0.1", "-U", "agent", "-d", "app"]
      interval: 1s
      timeout: 3s
      retries: 60

x-evalh:
  address: postgres:5432
  env:
    DATABASE_URL: postgresql://agent:agent@{host}:{port}/app
```

`x-evalh` is evalh's part: `address` is the container and port to connect to, and `env` holds the
connection details as environment variables. evalh fills in `{host}` and `{port}`.

- **Fresh for every run.** Each run starts its own empty copy and waits until its healthcheck passes
  before starting the agent, so give every service one. Parallel runs don't share anything.
- **Private network.** The services and the agent's container share a network of their own. The agent
  still reaches the internet. For the graders, the port is also open on this machine, on `127.0.0.1` only.
- **Up through grading, then removed**, also when the run is stopped or ends in an error. If evalh itself is
  killed, a small guard process removes them; after a power cut, the next run with services does.
- **Data in the run folder.** Mount `${EVALH_DATA}` (it becomes `services/<name>/` in the run folder)
  where the service keeps its data. `evalh grade <run>` starts the services again on a copy of that
  data, with the compose file the run used, so grading again never changes the run. It works even if
  the service's folder has changed or gone since. Right after a run it waits, for up to a minute,
  until the services have finished shutting down.

Things to know when writing a compose file:

- Set `user: "${EVALH_UID}:${EVALH_GID}"` (you) if the image allows it. Otherwise its files belong to
  another user: evalh may not be able to grade the run again, or to delete the copies it grades on
  (it says where they are; delete them with root access).
- Pin the image at least to a major version: a later Postgres can't open an older one's files.
- Keep files of your own, such as SQL to load at the start, in the service's folder, which each run
  saves, and mount them read-only: `./init.sql:/docker-entrypoint-initdb.d/init.sql:ro`.
- evalh refuses `ports`, `networks`, `container_name` and named volumes, which would clash between
  runs or keep data outside the run folder, and `include` and `extends`, whose files it doesn't check.

evalh doesn't tell the agent that a service exists: say so in `prompt.md`, for example "A Postgres
database is available at `$DATABASE_URL`".

The first grading uses the live services, so what a grader writes there stays in the run's data.

### Graders

A grader is a shell command run from the evaluation folder with:

| Variable | |
|---|---|
| `RUN_DIR` | The run folder (the agent's transcript is in `agent-session/`, its files in `workspace/`) |
| `EVAL_DIR` | The evaluation folder |
| `GRADE_DIR` | The grader's own folder for any files it writes |
| `TRANSCRIPT` | The agent's transcript export, trimmed for this grader (see below). Not set when the run has no export |
| Services' variables | The `env` of each of the run's services, such as `DATABASE_URL`, for connecting from this machine |
| `SERVICES_NETWORK`, `SERVICES_ENV` | With services: their network, and a file with the variables for connecting inside it. For a grader's own container: `docker run --network "$SERVICES_NETWORK" --env-file "$SERVICES_ENV" ...` |

Its stdout is saved as `grades/<name>/output.txt` and stderr as `grades/<name>/log.txt`. What
it outputs and how it scores are up to the evaluation. Graders run on the host. A grader that
runs code the agent wrote should start its own container for it.

For model calls, graders can use:

```bash
evalh llm --model openai/gpt-6.2-sol --system rubric.md --input "$TRANSCRIPT"
evalh decide --model typesafe/jev-latest --questions questions.json --input state.json
```

`llm` prints the model's text; with `--json` it prints `{"text": ..., "usage": {"input": ..., "output": ...}}`.
`--reasoning` sets the thinking level (for example `medium` or `high`). The input can also be piped in.
There is no structured-output mode: ask for JSON in the prompt and check what comes back.

#### Trimming the transcript

An agent's export is far bigger than what a grader needs. In a 3.5 MB Hermes export, the messages
between the user and the agent were 2% and encrypted reasoning was half. So before each grader,
evalh trims the export and passes it as `$TRANSCRIPT`, saving it and a report of what was done in the
grader's folder (`transcript.jsonl`, `trim-report.txt`). The raw export stays in `agent-session/`.

evalh knows no agent's format. It discovers the structure from the file: every key path and what it
holds (text, labels such as a role or a tool name, ids, numbers, opaque data such as encrypted
content). It finds the conversation by looking for texts from its own log (what it sent the agent,
and the agent's reply at the end of each turn) and learns the labels that mark them, such as
`role=user` and `role=assistant`. Then, by default:

1. it drops empty values and opaque data;
2. it drops ids, numbers and repeated long text;
3. it cuts the remaining text to its first 200 and last 100 characters, the biggest groups first.

The conversation is never cut. The report ends with a check that every text from the log the agent
stored is still whole.

To see what it does to a run:

```bash
evalh trim value-screen/latest --report
```

An evaluation that needs to stress something else adds a trim file. `"trim"` in `evaluation.json`
applies to every grader; `"trim"` on a grader applies to that grader instead:

```json
{ "trim": "trim.json", "graders": [{ "name": "code", "trim": "trim-code.json", "command": "..." }] }
```

A trim file has rules, written with the paths and labels the report prints. Its rules always apply;
anything they don't name gets the default logic:

```json
{
  "budget": 600000,
  "keep_whole": [{ "path": ".messages[].tool_calls[].function.arguments", "labels": ["name=write_file"], "why": "C3 asks about the code" }],
  "cut": [{ "path": ".messages[].content", "labels": ["role=tool"], "head": 500, "tail": 200 }],
  "drop": [{ "path": ".system_prompt" }]
}
```

- `keep_whole`: never trimmed. `drop`: removed. `cut`: shortened to `head` and `tail` characters.
- `labels`: fields of the value's own object or the one above it, all of which must match.
- `budget` (characters, optional): the default logic stops as soon as the transcript fits. With
  no budget it runs in full.
- `notes` and each rule's `why` are for people; the report shows them.

Test a trim file on a run before using it: `evalh trim <run> --rules trim.json --report`. The
report warns about a rule that matched nothing, as happens when an agent's format changes. A trim
file names the agent's own keys, so it belongs to one agent's format.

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
  run.json           settings, agent image pin, built image id, ACP capabilities
  status.json        queued / building / waiting / running / paused / grading / shutting down / done / stopped / error
  log.txt            what happened
  events.jsonl       every ACP message
  settings/          copies of the prompt, step sheet, guide prompt, local agent setup, services
  services/<name>/   each service's data, such as the database files
  workspace/         the agent's files
  agent-session/     the agent's own transcript: its transcript files, at their paths in its home, and its export (transcript.jsonl) if its profile has one
  grades/<name>/     each grader's output.txt and log.txt, the transcript it was given (transcript.jsonl) and trim-report.txt, and services.env if the run had services
```

## Agents

`agents/<name>/` in the harness holds what evalh relies on:

- `profile.json`: the facts evalh needs (start command, home folder, transcript files, how
  logins and the model are set), taken from the agent's documentation. See
  [agents/CONTRACT.md](agents/CONTRACT.md);
- `Dockerfile`: a base image that installs the agent.

Your production setup goes in `<home>/agents/<name>/`:

- `Dockerfile` (optional): your user ID and extra software, starting with
  ```dockerfile
  ARG BASE
  FROM ${BASE}
  ```
- `home/` (optional): a template of the agent's home folder (config, prompt, skills, memories).
  Each run gets a fresh copy; the template is never changed. No logins in it.

### Hermes

The base image is the published `nousresearch/hermes-agent` image at the version pinned in the
profile's `image` (see Upgrading Hermes). Hermes speaks ACP
itself (`hermes acp`), with the image's own entrypoint kept. Set your user in the local Dockerfile:

```dockerfile
ARG BASE
FROM ${BASE}
ENV HERMES_UID=1000 HERMES_GID=1000
```

The template home is Hermes's `/opt/data` (config.yaml, SOUL.md, skills, memories). Don't put API
keys in its `.env`: they would override the ones evalh passes. ACP sessions use Hermes's
`hermes-acp` toolset; to match production, set `platform_toolsets.acp` in config.yaml.

Hermes's terminal tool sees services' variables such as `DATABASE_URL`, but its `execute_code` tool
hides them unless the template's config.yaml lists them:

```yaml
terminal:
  env_passthrough: [DATABASE_URL]
```

Hermes can run any provider in its profile's `providers` list: the ones Hermes and pi-ai both have.
On a ChatGPT subscription use `openai-codex/<model>` after `evalh login openai-codex`; with an API
key, `openai/<model>` and `OPENAI_API_KEY` in `.env`. The profile's notes say which providers are
left out and why.

#### Google (Gemini) needs a plugin

Since Hermes v1.0.0, Google (Gemini and Google AI Ultra) is no longer built into Hermes: it is the
catalog plugin `google`, which isn't in the Docker image. Without it, a `google/<model>` run fails:
Hermes doesn't offer Gemini models, so `evalh validate` reports the model as not offered. If
`GEMINI_API_KEY` is set, Hermes tries to install the plugin itself when it starts, but in evalh that
means a download in every run, because each run starts from a fresh copy of the template home.

Hermes installs plugins into its home (`<home>/plugins/`), so install it once into your template
home. Run Hermes's image against the template folder (no model calls):

```bash
mkdir -p ~/.evalh/agents/hermes/home
docker run --rm -it -v ~/.evalh/agents/hermes/home:/opt/data evalh-hermes-local:latest plugins install google
```

Then check that `~/.evalh/agents/hermes/home/plugins/` has the plugin, and leave the `.env`
Hermes may create there without keys. Put `GEMINI_API_KEY` in `~/.evalh/.env` and run with
`--model google/<model>`. Only the API key works through evalh: Google AI Ultra's sign-in has no
matching evalh login. Reinstall the plugin when you upgrade Hermes.

#### Upgrading Hermes

The Hermes version is set in one place: `image` in `agents/hermes/profile.json`, as
`nousresearch/hermes-agent:<tag>@sha256:<digest>`. evalh never upgrades by itself; a new Hermes
release changes nothing until you edit that line. Keep production on the same tag.

1. Pull the new release and read its digest:

   ```bash
   docker pull nousresearch/hermes-agent:<tag>
   ```

   ```bash
   docker image inspect --format '{{index .RepoDigests 0}}' nousresearch/hermes-agent:<tag>
   ```

2. Put `nousresearch/hermes-agent:<tag>@sha256:<digest>` in the profile's `image`.
3. Run `evalh validate <eval>`: it rebuilds the image and checks the login, the ACP handshake and
   the model.
4. Recheck the profile's notes that depend on the version: the OAuth client IDs, providers, the
   Google plugin (reinstall it into the template home), and the model list over ACP.

New runs use the new image; past runs keep their record of the pin they used. Docker keeps the old
image until you prune it, so going back is changing the line back.

## Development

```bash
npm run build
npm test      # no Docker or model calls: uses a fake ACP agent
npm run test:docker   # services with real Docker and Postgres; no model calls
```

## License

MIT
