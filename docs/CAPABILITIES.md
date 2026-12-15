# Capabilities: discover once, replay many

The single-run half of rote: how a task is discovered, what the capability artifact holds, how it replays, and how
it is offered to callers and gated before it runs unattended. The fleet that runs approved capabilities at scale is
in [FLEET_DESIGN.md](FLEET_DESIGN.md). The engine's full report (artifact schema, determinism, error handling,
escalation, safety) is [REPORT.md](../REPORT.md).

## The idea

1. **Discover once.** An LLM drives the real back-office UI toward a goal ("look up member 10001 and read their
   savings balance"), turn by turn, inside the safety gate. Discovery stops at confirmation screens; it never commits
   an irreversible action on its own.
2. **Compile** the run into a typed, versioned **capability artifact** (JSON, validated by one Zod schema): typed
   inputs and outputs, the steps, a ranked list of ways to find each element, the success condition, and the business
   outcomes it can recognize.
3. **Replay many times**, deterministically, with no model in the loop.
4. **Escalate** to a person on the same live browser session when replay cannot go on, then hand back.

## The capability artifact

- **Locators are semantic first and ranked.** Each element is a description plus an ordered list of strategies: role
  and accessible name, then a label or visible-text anchor, then a table-relative position, then CSS, then a
  described visual fallback. A single brittle CSS selector is never enough.
- **Steps carry their risk.** A step is irreversible if the policy gate says so or the artifact marks it
  `risk: "risky"`. Replay refuses to run an irreversible step unattended unless the caller has the authority to.
- **Recognizers classify every state** after each action: the expected next page, a known business outcome, a
  recoverable interstitial, a transient failure (retried), a session timeout, or unknown.
- **Inputs can be marked `redact`.** Credentials and other sensitive values never land in artifacts or logs. In
  replay's screenshots, every place a `redact` input's value shows (a field, or text such as "Signed in as …") is
  covered by a solid magenta mask; a screenshot whose mask cannot be shown to cover the value is replaced by a solid
  image of the page's size ([pixel tests](../src/surface/mask.test.ts)). Not covered: text drawn in a `<canvas>`, CSS
  generated content, closed shadow roots, and discovery's screenshots, taken before the artifact (and so its
  `redact` marks) exists.

The committed artifacts are in [artifacts/](../artifacts/): `member-lookup`, `open-sub-account`,
`open-sub-account-confirmed`, `transfer` and `transfer-history-lookup`. The last two are what the fleet runs.

## Replay needs no API key

Replay never imports the Anthropic SDK, and `ANTHROPIC_API_KEY` is read only by the `discover` command. Once an
artifact exists, every `replay`, `operator` and catalog run, and the whole fleet, works with no model dependency: no
API cost, no model latency, and no model in any decision.

## The result contract

Every replay returns one of four statuses:

| Status | Meaning |
| --- | --- |
| `success` | The success condition holds; the typed outputs are filled |
| `business_outcome` | A recognized, expected answer from the bank, such as `NO_SUCH_MEMBER`. Not a failure: the caller branches on its `code` |
| `needs_human` | Replay stopped and a person must decide (an unapproved capability, a risky step without authority, an escalation) |
| `failure` | Something unexpected; the result says what and where |

**`commitUncertain`.** A non-success result may also carry `commitUncertain` (`{irreversibleStepId, detail}`): the
run already *attempted* its irreversible step, so the commit may have happened, and the bank's history must be
checked before any retry. Without it, nothing irreversible was attempted and a retry is safe. Once the irreversible
step has been attempted, replay never reloads and never retries that step. The fleet's verify is built on this
marker ([FLEET_DESIGN.md](FLEET_DESIGN.md#verify-settle-and-defer)).

## The demo path

Start the mock bank in one terminal (`npm run mock`, on `http://localhost:4100`), then run these in another. In
PowerShell, escape the inner quotes of `--params` as shown; in Bash, drop the backslashes.

**1. Discover the member lookup** (needs `ANTHROPIC_API_KEY`; opens a real Chromium window and drives it live):

```
npx tsx src/cli/index.ts discover
```

It writes `artifacts/member-lookup.json` and an evidence run under `evidence/runs/cli/` (git-ignored; replay's runs
go there too).

**2. Replay it** (no API key):

```
npx tsx src/cli/index.ts replay --artifact artifacts/member-lookup.json --params '{\"username\":\"operator\",\"password\":\"operator\",\"memberId\":\"10001\"}'
```

It logs `replay: success` with `outputs.savingsBalance`.

**3. An unknown member is a business outcome, not a crash:**

```
npx tsx src/cli/index.ts replay --artifact artifacts/member-lookup.json --params '{\"username\":\"operator\",\"password\":\"operator\",\"memberId\":\"99999\"}'
```

It logs `status: "business_outcome"`, `code: "NO_SUCH_MEMBER"`. The CLI exits non-zero for every status but
`success`, so read `status` and `code` in the JSON log, not only the exit code.

**4. A person on the same live session:**

```
npx tsx src/cli/index.ts operator --artifact artifacts/open-sub-account-confirmed.json --params '{\"username\":\"operator\",\"password\":\"operator\",\"memberId\":\"10001\",\"initialDeposit\":\"50.00\"}'
```

The artifact's last step is an irreversible **Confirm**, which replay refuses to run unattended. A headed Chromium
runs up to that step and pauses. Open the operator console at `http://localhost:4200`:
1. Click **Take control**: the console shows the pending step, the reason and a screenshot.
2. In the automation's own Chromium window, click **Confirm** yourself: the same session, not a new one.
3. Back in the console, optionally add a note, and click **Hand back**.
4. Replay re-perceives the page, sees the success condition now holds, and logs `operator: success`: resumed in
   place, not restarted.

Saved runs of each scenario are in the [evidence index](../evidence/history/README.md): discovery, replay success, the
business outcome, and the [escalation handoff](../evidence/history/escalation-handoff/).

## The catalog and its HTTP API

Every artifact under `artifacts/` is also a discoverable, typed, callable tool. `catalog list` returns each
capability's id, name and description with a JSON-Schema view of its inputs and outputs, generated from the artifact
so it cannot drift. `catalog invoke` validates parameters against that schema and runs the same replay as `replay`.

```
npx tsx src/cli/index.ts catalog list
npx tsx src/cli/index.ts catalog invoke member-lookup --params '{\"username\":\"operator\",\"password\":\"operator\",\"memberId\":\"10001\"}'
npx tsx src/cli/index.ts catalog serve        # the same two operations over HTTP, on :4300
```

```
curl http://localhost:4300/capabilities
curl -X POST http://localhost:4300/capabilities/member-lookup/invoke -H "content-type: application/json" -d "{\"params\":{\"username\":\"operator\",\"password\":\"operator\",\"memberId\":\"10001\"},\"entryUrl\":\"http://localhost:4100\"}"
```

`npm run demo:agent` lists the capabilities over HTTP, picks one by name, and invokes it with typed arguments, the way
a tool-calling model would. [A saved run](../evidence/history/catalog-agent-invoke/) shows it took the same replay path as
every other entry point. The fleet adds an asynchronous mode to the same endpoint
([FLEET_DESIGN.md](FLEET_DESIGN.md#the-async-api)).

## Confidence and approval

A newly discovered capability starts as `draft` and is refused for **unattended** replay (`needs_human`, before any
browser launches) until it has proven itself. Every promotion is logged to a per-capability history file.

- **Confidence** comes from how far down its own ranked strategies each step had to go to find its element.
  `--show-confidence` prints a run's score.
- **Promotion.** `--approve-unattended` opts one run of a `draft` capability in; that is how its history starts.
  After enough consecutive high-confidence runs it promotes itself to `approved`. A person can also approve it
  directly: `npx tsx src/cli/index.ts catalog approve member-lookup --reason "manually verified"`.
- **An approval is bound to the artifact's version and content.** It records the version and the SHA-256 of the
  artifact's canonical JSON (keys sorted, no whitespace, after schema validation). A new version or any edit without
  one is refused until re-approved. Re-indenting the file or changing line endings changes nothing. A committed test
  fails if any committed artifact no longer matches its approval.
- **Fleet workers run only approved capabilities** and never opt a run in.

[A saved sequence](../evidence/history/confidence-approval-gate/) shows a capability refused while `draft`, promoted after
qualifying runs, then replaying unattended with no flag.

## Tenants and overrides

The mock bank serves three tenants of the same product ([mock-app/README.md](../mock-app/README.md)): `tenant-a` as
designed, `tenant-b` with relabeled controls, and `tenant-c` with deliberately hostile markup (no roles, no label
associations, no table for the balance).

- **One artifact serves all three.** A tenant override in [overrides/](../overrides/) changes only what differs: its
  entry URL and a few steps' strategies. `--tenant <id>` applies it.
- **The ranked strategies absorb the rest.** On `tenant-c`, every step fell back from its first strategy to a later
  one, and the lookup still read the same balance ([run](../evidence/history/replay-hostile-tenant/)); on `tenant-b` two
  steps drifted ([run](../evidence/history/replay-tenant-b/)). Each drift is logged, and it lowers the run's confidence.
- **Approvals cover overrides too.** An approval records the digest of each tenant's override, and a tenant run is
  refused if its override was never approved or has changed since.
