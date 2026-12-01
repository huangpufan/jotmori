---
name: ssot-closeout
description: Capture decisions, corrections, rejections, or verified pitfalls/better practices immediately (even mid-session or in linked spaces), record handoffs and reconcile batch changes.
---

# SSOT Closeout

A task used as a source stays under its executor. Report discrepancies in the requested output. Changing the source task’s state needs separate authority.

For withdrawals or restricted sources, establish [permitted use](../ssot-preflight/references/source-retention.md#permitted-use) before reading related evidence. Check the explicit entry or default `SSOT/README.md`, its format, setup state, applicable protections and owner rules (you may read the entry header/headings in the same step as this `SKILL.md`, before opening linked owners). Once entry permissions and protections are verified, batch independent authorized reads and reuse current passages.

## One settled edit (formats 4 and 5 fast path)

When setup is complete and one accepted decision changes only prose in a single authorized owner (not protections, invariant tables, routes, sibling playbooks/child instructions, same-session superseded drafts, or matching repo-local skills; do not scan skill folders when none matches):

- **Verify authority first:** check approvers, effective scope, and dependencies. A proposal or missing approval leaves the current rule in force. Changes to protections, registers, routes, or multiple owners skip this fast path and follow **Choose the route** below.
- **Edit and compact in place:** update the passage with the accepted terms, source, scope, stated reason, and effective point, removing resolved `"Planned"` labels and single-task receipts while preserving unaffected terms and the only retained account of who chose the prior rule and why (within retention permissions). If the owner already stacks superseded guidance or chronological dated entries (`>=5` dated headings), consolidate active rules, live temporary windows, and unresolved proposals at the top (keeping their dates and uncertainty), drop single-task verification receipts while keeping unique reasons, and offload only superseded history to a separate cold file when allowed—or below a trailing `## History (cold)` / `## 历史记录（冷读）` heading if file layout is fixed (adding a 1-line split offer).
- **Read back and stop:** reopen the saved passage from disk (may batch right after saving) and verify the new terms, source, scope, and history. **Stop here**—readback completes a clean single-owner prose edit; do not open `decision-capture.md`, `ssot-preflight`, `memory-layout.md`, `context-tiering.md`, or run `ssot-check.py` unless the project requires extra checks.

For a bounded handoff, name the writable owners and supply only authorized evidence. Restrict actual access through the host when needed. Otherwise, format 5 continues with [general context spaces](../ssot-preflight/references/context-spaces.md#use-and-maintain-a-space), including lifecycle and handoff.

## Development repositories

- Without `SSOT/`, creation needs agreement (`$ssot-bootstrap`). While `SSOT/BOOTSTRAP.md` exists, update existing documents and leave remaining setup there.
- Known v2/v3 stays read-only pending agreed migration. List uncaptured durable facts and offer agreed migration. Unknown/future formats stay read-only without downgrade. Separate project workflows retain their explicit write authority, subject to the user's limits; they cannot rewrite an older SSOT or grant wider permission.
- Ordinary undeclared non-repository work skips closeout unless a record is requested. For format 4, reconcile this batch's verified changes in their single owner. Leave unverified concurrent changes for `$ssot-doctor` catch-up and tell the user. Read only needed [model](../ssot-preflight/references/memory-model.md) sections.

## Choose the route

- **Broader durable choice just settled** (register, route, protection, or multi-owner change outside the fast path above): follow [immediate decision capture](references/decision-capture.md) now. Batch reconciliation waits until the batch ends.
- **Pause, checkpoint or handoff requested:** follow [task continuation](../ssot-preflight/references/task-continuation.md) in the authorized task owner.
- **Batch end:** compare this task's diff, conversation and observations with the relevant owners. Include decisions and rejected alternatives, changed contracts or behavior, traps and causes, commands, workarounds and removal conditions, lasting directives, lasting findings, wrong SSOT statements and missing protected rules. Use [what to store](../ssot-preflight/references/memory-model.md#2-what-to-store-and-what-to-leave-out) if durability is unclear.

Before deciding nothing changed, open the owners for the touched areas and problems preflight surfaced. Reuse unchanged passages only under [preflight's reuse rule](../ssot-preflight/SKILL.md#2-read-what-this-task-needs). Correct stale guidance in scope even when recoverable from code. Updates already made count. If the owners still hold and nothing durable is missing, write nothing: no logs, timestamps or checked markers. Report the owners compared and why no update was needed. Stop here only when edits stay outside `SSOT/` and its routed owners with no moved, renamed or deleted files or linked headings. Otherwise, when no further SSOT edits remain, check any new or broader behavior claims with [claim check](../ssot-preflight/references/writing-memory.md#checking-behavior-claims), run `ssot-check.py` unless a prior check already covered the same unchanged result ([selected checks](../ssot-preflight/references/source-retention.md#selected-mechanical-checks) when restricted, otherwise `python3 <ssot-doctor skill directory>/assets/scripts/ssot-check.py SSOT --since <commit>`, using `HEAD` if uncommitted), resolve or report findings in scope, and handle any `compaction candidates` line: auto-compact touched safe items and re-verify, and for untouched, external-owner, or layout-split candidates NEVER open untouched files, `memory-layout.md`, or `context-tiering.md`—relay the concrete target and action directly from the checker summary line as one 1-line proposal and stop here.

For remaining durable changes, follow [batch reconciliation](references/batch-closeout.md), starting at step 2. Committing and pushing follow the project's rules.
