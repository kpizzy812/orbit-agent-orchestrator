# What a change of the orchestrator leader keeps and what it ends

The code is in `src/orchestra/mandate.mjs`; the tests are in `test/leader-switch-work.test.mjs`.

An orchestrator connection has two lifetimes.

| | `generation`: the term of one leader | `mandate`: the connection |
|---|---|---|
| Starts anew when | the provider changes, plus everything in the next column | the orchestrator is switched on, moved to another chat or topic, or leaves the private mode |
| Moving the leader to another account of the same provider | stays | stays |
| Guards | leader turns, owner approvals, read-only scopes, digests, posts, buttons | delegated tasks: start, resume after a restart, ordinary worker tools, the way of the result back; heavy queue; backlog runs |

Rules:

1. A leader route is valid only within its own term. Switching A → B → A does not revive the first term.
2. **The mandate never validates an approval.** `approvals.verify()` and `decide()` compare the generation exactly, as before.
   After a switch an old button does nothing, a confirmed action that has not started is cancelled, and a running approved
   task gets no proof any more: it may finish and report, but after a restart it does not start again without a new approval.
3. A read-only scope attached to a task gives a proof only within the term it was attached in.
4. Leaving the private mode ends the mandate: the results of that work do not go to a cloud leader. It learns only the
   project, the agent and the reason, without the brief, and nothing at all about a sealed project.
5. Tasks saved before the mandate existed carry only a generation, which then counts as both.

## No silent loss

Every task that owes the leader a result is registered in `state.orchestra.watch` until the result is there.

- When the bot drops a task, the leader gets `Result (cancelled)` with the reason. Tasks dropped together (a restart) make one message.
- On each orchestrator tick the registry is compared with the tasks that run or wait. An entry without a task on two ticks
  in a row is removed and reported. A heavy slot is free from that moment, also after a restart.
- A worker result the old leader was still reading is handed to the new leader, with a note to check what is already done.
- While the orchestrator is off there is no leader to tell; the chat of the task says that it was cancelled.
