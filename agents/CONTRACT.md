# Agent contract

What evalh needs to know about an agent harness to run it. Each agent in `agents/<name>/`
fills in these facts in `profile.json`. evalh is general: it reads the facts and does the
same steps for every agent. It never contains code written for one agent.

Profiles ship with the repo, so they hold no personal information: no logins, no paths on
your machine, no prompts. Your own setup lives outside the repo (see "Your local setup").

## What evalh does with a profile

For each run (and for the handshake in `evalh validate`):

1. Build the image: the profile's base `Dockerfile`, then your local Dockerfile on top (if any).
2. Copy your template home folder (`<home>/agents/<name>/home/`) to a fresh folder. The template
   is never written to, so parallel runs never share a home and nothing carries over between runs.
3. Put the logins in: API keys as environment variables; an OAuth login written into the home copy
   in the agent's format (see "Providers and logins").
4. Write the evaluation's model into the home copy's config file, if the profile says how (see "Model").
5. Start the evaluation's services, if it has any. The agent's container joins their network and gets
   their connection details as environment variables.
6. Start the container with the home copy and the workspace mounted, and run the start command.
   Talk to the agent over ACP. If the agent offers a model choice over ACP, evalh sets the model
   there too, which also checks that the agent has it.
7. After the run: copy the transcript files into the run's `agent-session/` (at the same paths as in
   the home), save a refreshed OAuth login back to the store, delete the home copy.

## The facts

Every fact comes from the agent's documentation. Where the docs are silent, its source code
is the documentation. Gathering facts never needs a test run.

### Source and version

| Fact | Meaning |
|---|---|
| `image` | The agent's published image, pinned by tag and digest: `<name>:<tag>@sha256:<digest>`. The only place the agent's version is set. The tag is for people (match production to it); Docker uses the digest, so a re-pushed tag changes nothing. Each run records it. |
| `Dockerfile` | The base image: `ARG AGENT_IMAGE` and `FROM ${AGENT_IMAGE}` (evalh passes `image`), plus only what evalh needs to run it (for example, letting the agent write in `container.workspace`). It names no version itself. |

### ACP

| Fact | Meaning |
|---|---|
| `acp.native` | `true` if the agent speaks ACP itself; `false` if `agents/<name>/adapter/` provides it |
| `acp.start` | The command that starts the agent in ACP mode (stdin/stdout) |

### Container

| Fact | Meaning |
|---|---|
| `container.home` | The agent's home folder (settings, logins, sessions), where the home copy is mounted |
| `container.workspace` | Where the agent works; the run's `workspace/` is mounted here |

evalh always keeps the image's own entrypoint and passes `acp.start` to it as arguments
(`docker run <image> <acp.start...>`). If an image's entrypoint doesn't run its arguments, the
agent's Dockerfile replaces it with an `ENTRYPOINT` line.

The agent must run as your user, or the files it writes in the home copy and workspace aren't
yours. Your user ID differs between machines, so this is set in your local Dockerfile, not the
profile. The profile's notes say how for each agent.

### Transcript

| Fact | Meaning |
|---|---|
| `transcript.paths` | Files or folders in the home that hold the agent's record of the conversation, kept in `agent-session/` after the run. The rest of the home copy is deleted. |
| `transcript.format` | What they are, for whoever writes graders (for example "JSONL, one event per line" or "SQLite") |
| `transcript.export` | Optional. A command, run in the agent's image, that writes the transcript to stdout in the agent's own format. evalh saves it as `agent-session/transcript.jsonl`; graders read it as is. |

When the profile has `export`, evalh runs it at the end of every run that started the agent:
with `docker exec` in the agent's container while it still runs, or, if the container is already
gone (a crash, `evalh stop`, Ctrl-C), in a new container on the saved home copy, with the command
as its entrypoint (the image's own entrypoint would start the agent's services, and their messages
would end up in the transcript). Both run as your user, like the agent, so they can read the home
copy. The run log says which one produced the export, or why neither did; the `paths` files are
kept either way. `evalh validate` runs the export at the end of its handshake.

### Providers and logins

Logins live in one place, the evalh home: OAuth logins in `auth.json` (filled with
`evalh login <provider>`) and API keys in `.env`, shared by the guide, the graders and the
agents. `auth.json` uses pi-ai's format.

`providers` lists the providers the agent and pi-ai both have, keyed by pi-ai's name (the name an
evaluation's `model` uses, e.g. `openai-codex/gpt-6.1-sol`). Providers outside that overlap can't be
used through evalh. Each entry:

| Fact | Meaning |
|---|---|
| `name` | The agent's name for the provider, e.g. `openai-api` for pi-ai's `openai` |
| `key` | The environment variable the agent reads the provider's API key from, if it takes one. evalh reads the key from `.env` (by pi-ai's name, e.g. `OPENAI_API_KEY`) and passes it under this name. |
| `oauth` | If the agent takes pi-ai's OAuth login for the provider: how (below) |
| `oauth.file` | The file in the home the agent keeps this login in (each provider can have its own) |
| `oauth.access`, `oauth.refresh` | Key paths of the tokens in that file |
| `oauth.expires` | Optional: key path of the expiry time (milliseconds). Without it, evalh reads the expiry from the token when it's a JWT. |
| `oauth.set` | Optional: fixed values the agent needs next to the tokens |
| `oauth.name` | Optional: the agent's name for the provider when it runs on this login, if it differs from `name` (Hermes: `xai-oauth` vs `xai`) |
| `oauth.as_key` | `true` instead of the above when pi-ai's login is really an API key (OpenRouter): the token is passed in `key` |

For Hermes and OpenAI Codex:

```json
"openai-codex": {
  "name": "openai-codex",
  "oauth": {
    "file": "auth.json",
    "access": "providers.openai-codex.tokens.access_token",
    "refresh": "providers.openai-codex.tokens.refresh_token",
    "set": { "providers.openai-codex.auth_mode": "chatgpt" }
  }
}
```

**Client IDs.** An OAuth login only works for the app (client ID) it was made for, and a harness
refreshes it as the app it presents itself as. Listing `oauth` for a provider means: the agent
presents the same app's client ID as pi-ai's login (Codex's for `openai-codex`, Claude Code's for
`anthropic`). Check that in the agent's source when writing the entry, and again when upgrading
the agent; evalh doesn't track client IDs. A stored login with a `clientId` field of its own was
made for this install only (pi-ai registered a client at login), so evalh never gives it to an
agent.

Which logins the agent gets:

- With a model whose provider has a usable OAuth login in the store and an `oauth` entry: that
  login only, and no API keys, so the agent can't fall back to paying by key.
- Otherwise, that provider's API key only.
- Without a model: every OAuth login the agent takes and every API key it knows.

A run using an OAuth login holds a lock on it: a refresh in one run would cancel the token
in another. After the run evalh reads the tokens back from the same paths and saves them to
the store.

API keys must not be set in the agent's own files in the template home (Hermes: its `.env`), or
they override the ones evalh passes. Say so in `notes`.

### Model

| Fact | Meaning |
|---|---|
| `model.acp_value` | How the agent names the model in its ACP model choice, if not the evaluation's `provider/model`: a template with `{provider}` and `{model}`, e.g. `{provider}:{model}` |
| `model.file` | Only for an agent with no model choice over ACP: its config file, relative to its home. JSON, or YAML for `.yaml`/`.yml` (comments are kept). |
| `model.set` | With `model.file`: key paths and the values to write, with `{provider}` (the agent's name, from `providers`) and `{model}` from the evaluation's `provider/model` |

ACP is the way evalh sets the model: when the agent offers a model choice (an option with
category or id `model`), evalh selects the model there before the first message, which also
checks that the agent has it. Add `model.file` and `model.set` only for an agent that offers no
such choice, or that doesn't list a model it can run; evalh then writes the model into the config
file before the agent starts, and a model missing from the ACP list is only noted. With neither,
an evaluation with a `model` can't run with this agent.

### Notes

`notes` is a list of anything else worth knowing: which docs the facts came from, gaps, and
differences from a production setup.

## Your local setup (not in the repo)

```
<home>/agents/<name>/
  Dockerfile   optional: your user ID and extra software on top of the base image
               (starts with ARG BASE / FROM ${BASE})
  home/        optional: the template home folder: your production config, prompt, skills, memories
```

Logins stay in your evalh login store, never in the template.
