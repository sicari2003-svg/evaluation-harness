# Agent contract (draft)

What evalh needs to know about an agent harness to run it. Each agent in `agents/<name>/`
fills in these facts in `profile.json`. evalh is general: it reads the facts and does the
same steps for every agent. It never contains code written for one agent.

Profiles ship with the repo, so they hold no personal information: no logins, no paths on
your machine, no prompts. Your own setup lives outside the repo (see "Your local setup").

## What evalh does with a profile

For each run:

1. Build the image: the profile's base `Dockerfile`, then your local Dockerfile on top (if any).
2. Copy your template home folder into the run folder. The template is never written to,
   so parallel runs never share a home and nothing carries over from one run to the next.
3. Put the login in: API keys as environment variables; an OAuth login written into the home copy
   in the agent's format (see "Logins").
4. Start the container with the home copy and the workspace mounted, and run the start command.
5. Set the model: in the home copy's config file before the start (see "Model"), or over ACP after it.
   Then talk to the agent over ACP.
6. After the run: keep the transcript files, save a refreshed OAuth login back to your login store,
   delete the rest of the home copy.

## The facts

Every fact comes from the agent's documentation. Where the docs are silent, its source code
is the documentation. Gathering facts never needs a test run.

### Source and version

| Fact | Meaning |
|---|---|
| `version` | The pinned version of the agent (and of the adapter, if it has one) |
| `Dockerfile` | A base image with the agent installed at the pinned version, nothing else |

### ACP

| Fact | Meaning |
|---|---|
| `acp.native` | `true` if the agent speaks ACP itself; `false` if `agents/<name>/adapter/` provides it |
| `acp.start` | The command that starts the agent in ACP mode (stdin/stdout) |

### Container

| Fact | Meaning |
|---|---|
| `container.user` | The user the agent runs as. Files it writes must come out owned by you. |
| `container.home` | The agent's home folder (settings, memories, sessions), where the home copy is mounted |
| `container.workspace` | Where the agent works; the run's `workspace/` is mounted here |

### Transcript

| Fact | Meaning |
|---|---|
| `transcript.paths` | Files or folders in the home that hold the agent's record of the conversation. Kept after the run; the rest of the home copy is deleted. |
| `transcript.format` | What they are, for whoever writes graders (for example "JSONL, one event per line" or "SQLite, sessions and messages tables") |

### Logins

Logins live in one place: your evalh login store (`evalh login <provider>`), shared by the
guide, the graders and the agents. Its format is pi-ai's.

| Fact | Meaning |
|---|---|
| `keys` | Environment variable per provider, e.g. `{"openai": "OPENAI_API_KEY"}`. evalh passes API keys this way. |
| `keys_overridden_by` | Files in the home that would override those variables (Hermes: `.env`). The template must not set the keys there. |
| `oauth.file` | The agent's OAuth login file, relative to its home, e.g. `auth.json` |
| `oauth.providers` | Per provider (pi-ai's provider id): the agent's client ID, and where each token goes in the file (see below) |

An OAuth token can only be used by an app with the same client ID as the one that created it.
evalh writes a login into the agent's file only when the profile has that provider and the
client IDs match. Otherwise the run stops with an error before it starts.

Where each token goes is a key path in the JSON file. For Hermes and OpenAI Codex, for example:

```json
"oauth": {
  "file": "auth.json",
  "providers": {
    "openai-codex": {
      "client_id": "app_EMoamEEZ73f0CkXaXp7hrann",
      "access": "providers.openai-codex.tokens.access_token",
      "refresh": "providers.openai-codex.tokens.refresh_token",
      "expires": null,
      "set": { "providers.openai-codex.auth_mode": "chatgpt" }
    }
  }
}
```

`access` and `refresh` are required. `expires` is the path of the expiry time, or `null` if the
agent doesn't store one (evalh then reads it from the token when it is a JWT). `set` lists fixed
values the agent needs next to the tokens.

A run using an OAuth login holds a lock on it: a refresh in one run would cancel the token
in another. After the run evalh reads the tokens back from the same paths and saves them to
the store.

### Model

| Fact | Meaning |
|---|---|
| `model.file` | The agent's config file, relative to its home, e.g. `config.yaml`. JSON or YAML. |
| `model.key` | The key path that holds the model, e.g. `model.default` |
| `model.format` | How the agent names models, if not the same as the evaluation's `model`, e.g. `{provider}/{model}` |

If the profile has `model.file` and `model.key`, evalh writes the evaluation's model there in the
home copy before the agent starts. If not, it sets the model over ACP, when the agent offers a
model config option. If neither is possible, an evaluation with a `model` can't run with this agent.

## Your local setup (not in the repo)

```
<home>/agents/<name>/
  Dockerfile   optional: extra software on top of the base image (starts with ARG BASE / FROM ${BASE})
  home/        the template home folder: your production config, prompt, skills, memories
```

Logins stay in your evalh login store, never in the template.
