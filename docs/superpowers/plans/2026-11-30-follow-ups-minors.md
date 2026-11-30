# Follow-ups minors and the immudb recording race: plan

## Goal

Fix the immudb migration-recording race and every Minor the audit follow-ups program left open, then review the
result in rounds and fix what each round finds, until a round confirms no new finding. Five lanes run in parallel;
no lane blocks another.

Sources: the follow-ups plan (`2026-11-24-audit-follow-ups.md`), its three final reviews and two scoped re-reviews,
and the Task 1-2 review. Items the follow-ups program fixed, documented or accepted are out of scope.

## Global Constraints

- One branch, `fix/minors-1`, from `master`. Lanes are worktrees under the session scratchpad, merged with
  `--no-ff -S`. Never `git stash` in a worktree.
- One GPG-signed commit per task with the message the task gives (headers at most 100 characters, body lines at
  most 100). No attribution lines. No `--no-verify`.
- Behaviour changes and bug fixes are test-first: the acceptance test fails at the base for the stated reason, then
  passes. A guard change shows the guard failing on a planted violation. Docs-only tasks run the docs specs.
- Scoped checks per task (`biome ci`, `eslint --max-warnings=0`, `prettier --check`, `tsc -p` per touched package,
  `node scripts/check-boundaries.mjs`, vitest `--maxWorkers=2` on the touched specs, plus
  `scripts/libs-vocabulary.spec.ts` and `scripts/spec-hygiene.spec.ts` whenever a spec or a libs file changes).
  The whole-repo `bun run check` runs at each lane merge.
- `:int` projects run with `INTEGRATION=1 TEST_POSTGRES_STARTUP_TIMEOUT_MS=360000 --maxWorkers=1` and the throwaway
  Redis on `127.0.0.1:16399`, never `localhost:6379`. A container start or hook timeout under load is re-run alone
  before it counts.
- No new npm dependency, no lockfile change. No test calls the real Stripe or OpenRouter API.
- Mixed versions: a change on the wire, in a metric or in a configuration rule must work while old and new replicas
  run side by side; a configuration that boots today still boots unless the task says otherwise.
- Docs change in the same commit as the behaviour they describe. Repo-relative paths only (the repository is public).

## Review loop

After the lanes merge: the batch gate (whole-repo check, coverage run, every `:int` project, the CI-only steps, both
topology smokes alone with the Trivy scans CI runs). Then review rounds: finders over the range, every finding of any
severity verified by refute-by-default skeptics, confirmed findings fixed in parallel worktrees, the next round scoped
to the fixes plus their regressions. The loop ends when a round confirms no new finding. At most four rounds; if the
fourth still finds new ones, stop and report them. Round 1 also covers the main-loop commits of the follow-ups program
that had no review of their own.

## Lanes

| Lane    | Worktree branch  | Tasks                                                                                                     |
| ------- | ---------------- | --------------------------------------------------------------------------------------------------------- |
| immudb  | `lane/m-immudb`  | 1 recording race (**review**), 2 restore runbook probe                                                    |
| kafka   | `lane/m-kafka`   | 3 per-invocation bound, 4 abandoned-attempt metric, 5 heartbeat stop set, 6 wrapper stack, 7 options scan |
| mesh    | `lane/m-mesh`    | 8 vouch by identity, 9 floor-to-second pin, 10 conflicting principal settings                             |
| ws      | `lane/m-ws`      | 11 graphql raw switch, 12 discriminating push e2e, 13 fake members port, 14 R5 later re-anchor            |
| tooling | `lane/m-tooling` | 15 spec-hygiene widening, 16 CLI log contexts, 17 docs-audit guard scope, 18 int-images hub prefix        |

Shared files: `libs/transport/README.md` (lane kafka: the Kafka sections; lane mesh: the gRPC sections),
`docs/OBSERVABILITY.md` (lane kafka only), `docs/TESTING.md` (lane tooling only), `docs/OPERATIONS.md` (lane immudb
only). A lane edits only its own sections and never re-pads a table another lane names.

## Task 1: the immudb recording race (**review**)

- **Goal:** runners that apply the same immudb migrations at once never fail because another runner recorded, or is
  recording, the same file. Today `record()` (`libs/immudb/src/migrations/immudb-migrations.ts`) rethrows a
  `read-conflict` when its re-read of the journal does not show the winner's row yet. That failed CI run 45467800186
  once ("survives two concurrent runs"). It is a boot-path race: two replicas with `IMMUDB_RUN_MIGRATIONS=true` can
  fail one boot.
- **Design:** establish the cause first (immudb 1.11.2 visibility of a just-committed row to a new transaction, and
  whether the conflict can come from another file id). Then retry the recording in a new transaction with a short
  bounded backoff: the winner's row becomes visible (skip), or the insert lands (applied), or `duplicate-key` leads
  back to the visible row; a spent budget rethrows the original error. Check `provision()` and `execIdempotent()`
  under the same concurrency.
- **Files:** `libs/immudb/src/migrations/immudb-migrations.ts`, its unit spec, `libs/immudb/test/immudb-migrations.int-spec.ts`,
  `libs/immudb/README.md`.
- **Acceptance:** unit, failing at the base: a commit that ends in `read-conflict` while the first re-read of the
  journal is empty and a later one shows the row returns "skipped" instead of throwing; a budget that runs out
  rethrows. `immudb:int`: the concurrent case runs at least four runners at once over several rounds and passes on
  ten consecutive runs; report whether the base reproduces the failure locally.
- **Commit:** `fix(immudb): retry recording a migration until the concurrent winner's row is visible`

## Task 2: the restore runbook, probed

- **Goal:** the immudb restore steps in `docs/OPERATIONS.md` rest on observed behaviour, not on a guess. The
  follow-ups program added "run the app's migrate job before the re-anchor" on the unconfirmed premise that a
  hot-restored fresh server lacks the app's user.
- **Design:** with the pinned `codenotary/immudb` image (containers the task starts and removes): provision and
  migrate server A, write rows, hot-backup the ledger database, start a fresh server B with the same signing key,
  create the database, hot-restore, then check whether the app user can log in on B, and whether the migrate job
  (`runImmudbMigrations`) on B succeeds and leaves the user able to log in and the journal intact. Record the commands
  and output. Reword the runbook to what was observed (keep the migrate step if it is needed or harmless; say which).
  If `immuadmin` cannot run against the image here, report it and leave the runbook as it is, marked unverified.
- **Files:** `docs/OPERATIONS.md`; the probe script stays outside the repository unless it becomes a spec.
- **Acceptance:** the probe output in the commit body; docs specs green.
- **Commit:** `docs(docs): ground the immudb restore steps in a hot-restore probe`

## Task 3: the per-invocation bound

- **Goal:** the docs say that the 45 s bound covers one `eachMessage` invocation: a message rethrown to kafkajs (the
  ledger consumer's redeliver exit, or a dead-letter send past 5 s) goes through the kafkajs consumer retrier, which
  sleeps without heartbeats (up to 30 s per retry, 8 retries, then a restart).
- **Files:** `docs/PERFORMANCE.md` (consumer section), `libs/transport/README.md` (the Kafka gotcha).
- **Acceptance:** docs specs green.
- **Commit:** `docs(transport,docs): say the 45 s message bound covers one eachMessage invocation`

## Task 4: abandoned attempts are visible

- **Goal:** an attempt the message budget abandons (it keeps running in the background) is counted, so a pile-up
  under a hung dependency shows on a dashboard.
- **Design:** a gauge of abandoned attempts still running, per topic (up when the budget abandons an attempt, down
  when it settles), created at 0 for each subscribed topic like the consumer counters. No new alert unless the
  existing rules need one to stay correct. `docs/OBSERVABILITY.md` metric table.
- **Files:** `libs/transport/src/kafka/kafka-retry.interceptor.ts`, the Kafka metrics module, specs,
  `docs/OBSERVABILITY.md`, `libs/transport/README.md`.
- **Acceptance:** unit, failing at the base: a handler that outlasts the budget raises the gauge by one until it
  settles, then lowers it; a handler within the budget leaves it at 0.
- **Commit:** `feat(transport,docs): count kafka attempts the message budget abandoned`

## Task 5: the heartbeat stop set

- **Goal:** after `UNKNOWN_MEMBER_ID` or `FENCED_INSTANCE_ID` the interceptor stops heartbeating for that message, as
  it does for the rebalance errors.
- **Files:** `libs/transport/src/kafka/kafka-retry.interceptor.ts` and spec.
- **Acceptance:** unit, failing at the base: after one heartbeat rejected with each of those errors no further
  heartbeat is sent while the work runs.
- **Commit:** `fix(transport): stop heartbeating once the member is unknown or fenced`

## Task 6: the redelivery error keeps the handler's stack

- **Goal:** the line kafkajs logs for a rethrown message ("Error when calling eachMessage") shows the handler's frames,
  not only the wrapper's.
- **Design:** the redelivery wrapper (`libs/transport/src/kafka/kafka-redelivery.ts`) carries the original stack
  (for example its own header line followed by the original's frames); it stays a retriable error for kafkajs.
- **Files:** `kafka-redelivery.ts` and its spec.
- **Acceptance:** unit, failing at the base: the wrapper's `stack` contains the original error's frames; the kafkajs
  retrier still classifies it as retriable.
- **Commit:** `fix(transport): keep the handler's stack on the redelivery error kafkajs logs`

## Task 7: the consumer options scan

- **Goal:** `libs/transport/src/kafka/kafka.options.spec.ts` counts only production consumers toward its floor and
  fails when a consumer passes its retry options by identifier instead of an object literal.
- **Files:** that spec.
- **Acceptance:** the spec fails on a planted identifier option and on a planted fixture counted as a consumer, then
  passes on the repository.
- **Commit:** `test(transport): count only production consumers; require literal retry options`

## Task 8: vouch for a served call's principal by identity

- **Goal:** inside a served gRPC call, identity leaves the process only for the principal received on that call (the
  same object), not for any principal that names the same user. A `runWithPrincipal` with the same user and other
  tenant, roles or staff sends no identity headers and no assertion.
- **Design:** the context interceptor marks the principal it adopts (as `markTokenVerified` marks an edge principal);
  `callerContextFromCls` vouches by that mark. Every shipped call path keeps its behaviour.
- **Files:** `libs/transport/src/grpc/grpc-caller-context.ts`, `grpc-context.interceptor.ts`, their specs, the gRPC
  round-trip spec, `libs/transport/README.md` (gRPC sections), `docs/SECURITY.md` if it states the rule.
- **Acceptance:** unit, failing at the base: the same-user, other-claims case sends nothing; characterisation: the
  round-trip spec and the principal-assertion e2e suites stay green.
- **Commit:** `fix(transport): vouch for a served call's principal by identity, not by user id`

## Task 9: the reuse window floors to the second

- **Goal:** a spec pins that the reuse age is measured from the floored `iat`.
- **Files:** `libs/transport/src/grpc/grpc-caller-context.spec.ts`.
- **Acceptance:** a sub-second clock case fails against a temporary edit that drops the floor, then passes.
- **Commit:** `test(transport): pin the floor-to-second reuse window of a signed assertion`

## Task 10: conflicting principal settings in one process

- **Goal:** a second application of the principal-assertion settings in one process with different settings is no
  longer silently last-wins.
- **Design:** equal settings are a no-op; different settings are refused or warned (choose and justify; a refusal
  must not break any suite that boots several apps in one process: check them all).
- **Files:** `libs/transport/src/grpc/grpc-principal-assertion.ts` and spec, `libs/transport/README.md`.
- **Acceptance:** unit, failing at the base: the second, different application is refused or warned; equal settings
  pass silently; every e2e suite stays green.
- **Commit:** `fix(transport): stop a second, different principal setting from silently winning`

## Task 11: the GraphQL factory guards a raw switch

- **Goal:** `createApolloDriverConfig` never lets a raw maintenance function that throws close a graphql-ws
  connection with 4500: it fails closed (4403, logged) like the shared reader.
- **Files:** `libs/graphql/src/apollo-config.factory.ts` and spec, `libs/graphql/README.md` if it states the rule.
- **Acceptance:** unit, failing at the base: with a raw throwing function, `onConnect` refuses as in maintenance.
- **Commit:** `fix(graphql): fail closed when a raw maintenance switch throws`

## Task 12: the monolith push case discriminates

- **Goal:** the monolith maintenance e2e case "pushes to no socket, and the push consumer's handler still resolves"
  fails when `pushToUser` throws (at present it also passes then, because the consumer's retry finds the dedupe key
  claimed).
- **Files:** `apps/monolith/test/maintenance.e2e-spec.ts`.
- **Acceptance:** the case fails against a temporary edit that makes `pushToUser` throw, then passes.
- **Commit:** `test(monolith): fail the maintenance push case when the push throws`

## Task 13: the fake members port answers in full

- **Goal:** `FakeMembersPort.listMembers` returns `joinedAt` and honours `limit` and `cursor` as `ListMembersHandler`
  does, and the contract spec runs those cases against both.
- **Files:** `domains/identity/src/testing/fake-tenancy-ports.ts`, `members-port.contract.spec.ts`.
- **Acceptance:** the new contract cases fail against the fake at the base and pass against the handler.
- **Commit:** `test(identity): give the fake members port joinedAt and paging like the handler`

## Task 14: R5 and the later of two re-anchors

- **Goal:** an R5 case where a ref matches only the later of two re-anchors, and is verified.
- **Files:** `domains/billing/src/application/commands/reconcile-ledger/checks/r5-verification.spec.ts`.
- **Acceptance:** the case fails against a temporary edit that checks only the first re-anchor, then passes.
- **Commit:** `test(billing): verify a ref that only the later of two re-anchors names`

## Task 15: the spec-hygiene guard, widened

- **Goal:** `scripts/spec-hygiene.spec.ts` also catches the braced sleep form, `setTimeout` from
  `node:timers/promises`, and a port-0 listen in object form; it covers the ai-stream e2e and `libs/*/src/testing`.
  Existing hits are fixed or allowlisted with a reason.
- **Files:** that spec, any spec it flags, `docs/TESTING.md` if it lists the guard's rules.
- **Acceptance:** each new rule fails on a planted violation, then the repository passes.
- **Commit:** `test(repo): widen the spec-hygiene guard to braced sleeps and object-form port 0`

## Task 16: the one-off CLIs pin their log context

- **Goal:** the migrate, dead-letter replay and ledger re-anchor CLI specs assert their JSON line's `context`
  (`DatabaseMigrate`, `DeadLetterReplay`, `LedgerReanchor`).
- **Files:** `libs/database/src/migrator/migrate-cli.spec.ts`, `libs/transport/src/kafka/dlq-replay-cli.spec.ts`,
  `domains/billing/src/presentation/cli/ledger-reanchor-cli.spec.ts`.
- **Acceptance:** each assertion fails against a temporary edit of its context constant, then passes.
- **Commit:** `test(database,transport,billing): pin the log context of each one-off cli`

## Task 17: the "only the gateway" guard reads every service source

- **Goal:** the `scripts/docs-audit.spec.ts` case that no source comment says only the gateway calls a service scans
  every non-spec source file under `apps/*/src` and `domains/*/src`, with the wording variants seen so far.
- **Files:** that spec.
- **Acceptance:** fails on a planted comment in another service, then passes.
- **Commit:** `test(repo): scan every service source for the only-the-gateway claim`

## Task 18: int-images and the hub prefix

- **Goal:** `scripts/int-images.mjs` prints each image as testcontainers would pull it when
  `TESTCONTAINERS_HUB_IMAGE_NAME_PREFIX` is set (Ryuk included), and as today when it is not.
- **Files:** `scripts/int-images.mjs` and spec, `docs/TESTING.md` if it describes the variable.
- **Acceptance:** spec cases, failing at the base, for the prefix with and without `RYUK_CONTAINER_IMAGE`.
- **Commit:** `fix(tooling): apply the testcontainers hub prefix in int-images`
