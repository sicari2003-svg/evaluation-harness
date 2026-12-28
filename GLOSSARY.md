# evalh

An evaluation harness: it runs an evaluation against an AI agent, lets a guide model or a person play the user, then runs the evaluation's own graders.

## Language

### Runs

**Run**:
One evaluation carried out once against an agent, from preparation through the conversation to its grades.
_Avoid_: Session (the agent's own conversation), job, trial

**Detached run**:
A **Run** carried out by a background worker, which people follow and steer from outside with status, answer and stop.
_Avoid_: Background job, daemon run

**Question**:
What a **Paused** run asks a person before it can go on, such as whether to continue after the agent hit a limit.
_Avoid_: Prompt (that is the opening message to the agent)

**Answer**:
A person's reply to a **Question**: a message to send, continue, or **Stop**.

**Stop**:
A person's request to end a **Run** early; the run ends **Stopped** and is not graded.
_Avoid_: Cancel, kill, abort

### Agents

**Agent**:
The AI agent being evaluated, such as Hermes, as it runs in its container during a **Run**.
_Avoid_: Bot, assistant, harness (evalh is the harness)

**Agent profile**:
What evalh must know about an **Agent**: its image, how to start it over ACP, its providers and its **Transcript**.
_Avoid_: Config, manifest

**Agent home**:
The **Agent**'s home folder for one **Run**, copied from your template home with the run's logins and model written in.
_Avoid_: Workspace

**Workspace**:
The folder the **Agent** works in during a **Run**, kept in the run folder.
_Avoid_: Agent home, working directory

**Transcript**:
The **Agent**'s own record of the conversation, exported in its native format for the graders.
_Avoid_: Log (evalh's log.txt), events (the ACP messages)

### Services

**Service**:
Something the **Agent** needs running beside it during a **Run**, such as a Postgres database. Each run has its own fresh copy, which stays up through grading.
_Avoid_: Dependency, sidecar, resource

### Run states

**Paused**:
The **Run** cannot go on until a person acts, and always has a **Question** for them.
_Avoid_: Waiting, blocked, suspended

**Waiting**:
The **Run** will go on by itself once something outside it clears, such as an OAuth login another run is using. No person needs to act.
_Avoid_: Paused, queued

**Done**:
The conversation reached its end because the guide or the person said so, and the **Run** can be graded.
_Avoid_: Finished, complete (a stopped run is finished too)

**Stopped**:
The **Run** ended because of a **Stop**, before the conversation reached its end.

**Error**:
The **Run** ended because something failed.
_Avoid_: Crashed, failed

**Shutting down**:
The conversation, and any grading, is over and the **Run**'s **Services** are being stopped; then the run is **Done**, **Stopped** or in **Error**.
_Avoid_: Stopping, closing

**Interrupted**:
The **Run**'s process is gone without the run having recorded how it ended.
_Avoid_: Crashed, dead

**Grading interrupted**:
The process grading a **Run** is gone before the grading ended. The run itself had ended, and can be graded again.
_Avoid_: Interrupted (that is the run)
