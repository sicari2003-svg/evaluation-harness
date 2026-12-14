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

**Interrupted**:
The **Run**'s process is gone without the run having recorded how it ended.
_Avoid_: Crashed, dead
