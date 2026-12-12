// Mock legacy back-office web app (fake data) used as the discovery/replay target.
// Exported unstarted so tests can mount it on an ephemeral port; mock-app/index.ts is the
// runnable bootstrap that calls app.listen(...).
//
// Two tenants share this one Express app: TENANT_A (mounted at "/", the app's original,
// unchanged behavior) and TENANT_B (mounted at "/tenant-b", different branding/labels). Routes
// are defined once in createTenantRouter() and mounted per tenant -- see mock-app/tenants.ts for
// what differs and mock-app/README.md for the full writeup.
import express, { type Request, type Response, type NextFunction, type Router } from "express";
import {
  createSession,
  deleteSession,
  findMember,
  getSession,
  clearPendingSubAccount,
  setPendingSubAccount,
  clearPendingTransfer,
  setPendingTransfer,
  appendLedgerEntry,
  allLedgerEntries,
  resetLedger,
  PERMISSION_DENIED_ID,
  type Session,
} from "./data.js";
import {
  renderLogin,
  renderHome,
  renderMemberDetail,
  renderNotFound,
  renderPermissionDenied,
  renderTransientInterstitial,
  renderSubAccountForm,
  renderUnexpectedDialog,
  renderSubAccountConfirm,
  renderCreated,
  renderNoPendingSubAccount,
  renderTransferForm,
  renderTransferConfirm,
  renderTransferSubmitted,
  renderNoPendingTransfer,
  renderSystemUnavailable,
  renderTransferHistory,
} from "./views.js";
import { mountRouter, redactingErrorHandler, requestId } from "../src/http/errorHandler.js";
import { MEMO_MAX_LENGTH, truncateMemo, validateTransfer } from "./transfer.js";
import { TENANTS, TENANT_A, tenantUrl, type TenantConfig } from "./tenants.js";

const TRANSIENT_RATE = 0.3;

let transientEnabled = false;
// One-shot (/control/transient/next): the NEXT authenticated tenant request gets the interstitial
// (before any handler runs, so nothing is written), then the flag clears. Deterministic and
// cross-process, unlike the random 30% mode.
let transientNextArmed = false;
let unexpectedDialogEnabled = false;
// Bank fault knobs for the fleet's "bank slow or down" scenarios (docs/DECISIONS.md D6):
//   "on"          -- every tenant route (except /login) returns 503 BEFORE any write.
//   "after-write" -- POST .../transfer/confirm appends the ledger row, THEN returns the 503.
let errorMode: "off" | "on" | "after-write" = "off";
let latencyMs = 0;
// History visibility delay (/control/history-lag/:ms, step-09 reviewer decision 4): a ledger row shows
// on the history pages (rows AND the "Matching transfers" count) only once `historyLagMs` have passed
// since it was written, like a bank whose history is fed by a batch or a replica. 0 = off (default).
// /control/ledger (the oracle) always sees every row at once. The rule is applied at read time
// (row.at + current lag <= now), so changing the knob changes what existing rows' visibility is.
let historyLagMs = 0;
// UI break (/control/ui-break/:mode?tenant=<id>, Step 14's circuit-breaker demo), per tenant ("*": every tenant):
//   "hard"  -- the member page's Transfer button is renamed "Move Funds" (a vendor redesign). Both of the transfer
//              capability's step-06 strategies fail, so replay returns `failure` BEFORE anything irreversible; nothing
//              reaches the ledger, and member-lookup (which never clicks it) is unaffected.
//   "drift" -- the transfer pages (form, confirm, submitted) render with tenant-c's hostile markup. Transfers still
//              succeed, by their last strategies, at a low confidence; member-lookup is unaffected.
const uiBreak = new Map<string, "hard" | "drift">();
export const UI_BREAK_TRANSFER_LABEL = "Move Funds";

function uiBreakFor(tenant: TenantConfig): "hard" | "drift" | undefined {
  return uiBreak.get(tenant.id) ?? uiBreak.get("*");
}
/** The tenant config the transfer pages render with: hostile markup under "drift". */
function transferPagesTenant(tenant: TenantConfig): TenantConfig {
  return uiBreakFor(tenant) === "drift" ? { ...tenant, hostile: true } : tenant;
}

function visibleInHistory(row: { at: string }, now: number): boolean {
  return historyLagMs === 0 || Date.parse(row.at) + historyLagMs <= now;
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(value);
  }
  return out;
}

function createTenantRouter(tenant: TenantConfig): Router {
  const router = express.Router();

  function sessionFromReq(req: Request): Session | undefined {
    const token = parseCookies(req.headers.cookie)[tenant.cookieName];
    return getSession(token);
  }

  function sessionOf(res: Response): Session {
    return res.locals.session as Session;
  }

  // Auth gate: everything except /login requires a valid session for THIS tenant.
  router.use((req: Request, res: Response, next: NextFunction) => {
    if (req.path === "/login") {
      next();
      return;
    }
    const session = sessionFromReq(req);
    if (!session) {
      res.redirect(tenantUrl(tenant, "/login"));
      return;
    }
    res.locals.session = session;
    next();
  });

  // Artificial latency (/control/latency/:ms) and hard-error mode (/control/errors/on).
  router.use(async (req: Request, res: Response, next: NextFunction) => {
    if (req.path === "/login") {
      next();
      return;
    }
    if (latencyMs > 0) await new Promise((resolve) => setTimeout(resolve, latencyMs));
    if (errorMode === "on") {
      res.status(503).send(renderSystemUnavailable(tenant));
      return;
    }
    next();
  });

  // Transient interstitial: one-shot via /control/transient/next, or random via /control/transient/on|off.
  router.use((req: Request, res: Response, next: NextFunction) => {
    if (req.path === "/login") {
      next();
      return;
    }
    if (transientNextArmed) {
      transientNextArmed = false;
      res.status(200).send(renderTransientInterstitial(tenant, req.originalUrl));
      return;
    }
    if (transientEnabled && Math.random() < TRANSIENT_RATE) {
      res.status(200).send(renderTransientInterstitial(tenant, req.originalUrl));
      return;
    }
    next();
  });

  router.get("/login", (_req, res) => {
    res.send(renderLogin(tenant));
  });

  router.post("/login", (req, res) => {
    const username = String(req.body.username ?? "").trim();
    const password = String(req.body.password ?? "").trim();
    if (!username || !password) {
      res.status(200).send(renderLogin(tenant, "User ID and Password are required."));
      return;
    }
    const session = createSession(username);
    res.cookie(tenant.cookieName, session.token, { httpOnly: true });
    res.redirect(tenantUrl(tenant, "/"));
  });

  router.get("/", (_req, res) => {
    res.send(renderHome(tenant, sessionOf(res).username));
  });

  router.get("/member/search", (req, res) => {
    const id = String(req.query.id ?? "").trim();
    res.redirect(tenantUrl(tenant, `/member/${encodeURIComponent(id)}`));
  });

  router.get("/member/:id", (req, res) => {
    const id = req.params.id;
    if (id === PERMISSION_DENIED_ID) {
      res.status(200).send(renderPermissionDenied(tenant, id));
      return;
    }
    const member = findMember(id);
    if (!member) {
      res.status(200).send(renderNotFound(tenant, id));
      return;
    }
    res.send(renderMemberDetail(tenant, member, uiBreakFor(tenant) === "hard" ? UI_BREAK_TRANSFER_LABEL : undefined));
  });

  router.get("/member/:id/sub-account", (req, res) => {
    const id = req.params.id;
    const acknowledged = req.query.ack === "1";
    if (unexpectedDialogEnabled && !acknowledged) {
      res.status(200).send(renderUnexpectedDialog(tenant, id));
      return;
    }
    res.send(renderSubAccountForm(tenant, id));
  });

  router.post("/member/:id/sub-account", (req, res) => {
    const id = req.params.id;
    const accountType = String(req.body.accountType ?? "");
    const initialDeposit = String(req.body.initialDeposit ?? "");
    setPendingSubAccount(sessionOf(res), id, { accountType, initialDeposit });
    res.redirect(tenantUrl(tenant, `/member/${encodeURIComponent(id)}/sub-account/confirm`));
  });

  router.get("/member/:id/sub-account/confirm", (req, res) => {
    const id = req.params.id;
    const session = sessionOf(res);
    if (!session.pendingSubAccount || session.pendingSubAccount.memberId !== id) {
      res.status(200).send(renderNoPendingSubAccount(tenant, id));
      return;
    }
    res.send(renderSubAccountConfirm(tenant, id, session.pendingSubAccount.draft));
  });

  router.post("/member/:id/sub-account/confirm", (req, res) => {
    const id = req.params.id;
    clearPendingSubAccount(sessionOf(res));
    res.status(200).send(renderCreated(tenant, id));
  });

  router.get("/member/:id/transfer", (req, res) => {
    const id = req.params.id;
    if (id === PERMISSION_DENIED_ID) {
      res.status(200).send(renderPermissionDenied(tenant, id));
      return;
    }
    if (!findMember(id)) {
      res.status(200).send(renderNotFound(tenant, id));
      return;
    }
    res.send(renderTransferForm(transferPagesTenant(tenant),id));
  });

  router.post("/member/:id/transfer", (req, res) => {
    const id = req.params.id;
    const from = findMember(id);
    if (!from) {
      res.status(200).send(renderNotFound(tenant, id));
      return;
    }
    const result = validateTransfer(from, {
      toMemberId: String(req.body.toMemberId ?? ""),
      amount: String(req.body.amount ?? ""),
      memo: String(req.body.memo ?? ""),
    });
    if (!result.ok) {
      res.status(200).send(renderTransferForm(transferPagesTenant(tenant),id, result.error));
      return;
    }
    setPendingTransfer(sessionOf(res), id, {
      toMemberId: result.toMemberId,
      amount: result.amount,
      memo: result.memo,
    });
    res.redirect(tenantUrl(tenant, `/member/${encodeURIComponent(id)}/transfer/confirm`));
  });

  router.get("/member/:id/transfer/confirm", (req, res) => {
    const id = req.params.id;
    const session = sessionOf(res);
    if (!session.pendingTransfer || session.pendingTransfer.memberId !== id) {
      res.status(200).send(renderNoPendingTransfer(tenant, id));
      return;
    }
    res.send(renderTransferConfirm(transferPagesTenant(tenant), id, session.pendingTransfer.draft));
  });

  // THE irreversible step. Re-validates (never trusts the session draft blindly), truncates the
  // memo silently, appends to the ledger, clears the draft. In "after-write" error mode the
  // commit has happened by the time the 503 goes out.
  router.post("/member/:id/transfer/confirm", (req, res) => {
    const id = req.params.id;
    const session = sessionOf(res);
    const pending = session.pendingTransfer;
    const from = findMember(id);
    if (!pending || pending.memberId !== id || !from) {
      res.status(200).send(renderNoPendingTransfer(tenant, id));
      return;
    }
    const result = validateTransfer(from, pending.draft);
    if (!result.ok) {
      clearPendingTransfer(session);
      res.status(200).send(renderTransferForm(transferPagesTenant(tenant),id, result.error));
      return;
    }
    const entry = appendLedgerEntry({
      tenantId: tenant.id,
      fromMemberId: id,
      toMemberId: result.toMemberId,
      amount: Number(result.amount),
      memo: truncateMemo(result.memo),
    });
    clearPendingTransfer(session);
    if (errorMode === "after-write") {
      res.status(503).send(renderSystemUnavailable(tenant));
      return;
    }
    res.status(200).send(renderTransferSubmitted(transferPagesTenant(tenant), id, entry));
  });

  // Read-only. Shows only THIS tenant's rows that involve the member; ?memo= keeps rows whose
  // stored (already truncated) memo contains the text. With a history lag set, a row appears only
  // once it is old enough (visibleInHistory).
  router.get("/member/:id/history", (req, res) => {
    const id = req.params.id;
    if (id === PERMISSION_DENIED_ID) {
      res.status(200).send(renderPermissionDenied(tenant, id));
      return;
    }
    if (!findMember(id)) {
      res.status(200).send(renderNotFound(tenant, id));
      return;
    }
    const memo = typeof req.query.memo === "string" ? req.query.memo : "";
    const now = Date.now();
    const rows = allLedgerEntries().filter(
      (r) =>
        r.tenantId === tenant.id &&
        (r.fromMemberId === id || r.toMemberId === id) &&
        (memo === "" || r.memo.includes(memo)) &&
        visibleInHistory(r, now),
    );
    res.send(renderTransferHistory(tenant, id, memo, rows));
  });

  return router;
}

const app = express();
app.use(requestId());
app.use(express.urlencoded({ extended: true }));

// Fleet/test controls are registered BEFORE the tenants on purpose: tenant-a is mounted at "/", so
// its auth gate would otherwise redirect a cookie-less script (the fleet's chaos and ledger-check
// scripts have no session) to /login. Every /control/* route lives here.
// Test oracle: ALL ledger rows, every tenant. Fleet workers must never call this.
app.get("/control/ledger", (_req, res) => {
  res.json({ memoMaxLength: MEMO_MAX_LENGTH, entries: allLedgerEntries() });
});

app.get("/control/ledger/reset", (_req, res) => {
  resetLedger();
  res.type("text/plain").send("ledger: reset");
});

app.get("/control/latency/:ms", (req, res) => {
  const ms = Number(req.params.ms);
  if (!Number.isInteger(ms) || ms < 0 || ms > 60_000) {
    res.status(400).type("text/plain").send("latency must be an integer 0..60000 (ms)");
    return;
  }
  latencyMs = ms;
  res.type("text/plain").send(`latency: ${latencyMs}ms`);
});

app.get("/control/history-lag/:ms", (req, res) => {
  const ms = Number(req.params.ms);
  if (!Number.isInteger(ms) || ms < 0 || ms > 600_000) {
    res.status(400).type("text/plain").send("history lag must be an integer 0..600000 (ms)");
    return;
  }
  historyLagMs = ms;
  res.type("text/plain").send(`history lag: ${historyLagMs}ms`);
});

// ?tenant=<id> scopes it to one tenant; without it, every tenant ("*"). "off" clears that scope (without ?tenant:
// everything). A tenant's own setting wins over "*".
app.get("/control/ui-break/:mode", (req, res) => {
  const mode = req.params.mode;
  const tenant = typeof req.query.tenant === "string" ? req.query.tenant : undefined;
  if (mode !== "off" && mode !== "hard" && mode !== "drift") {
    res.status(400).type("text/plain").send("mode must be off, hard or drift");
    return;
  }
  if (tenant !== undefined && !TENANTS.some((t) => t.id === tenant)) {
    res.status(400).type("text/plain").send(`unknown tenant (known: ${TENANTS.map((t) => t.id).join(", ")})`);
    return;
  }
  if (mode === "off") {
    if (tenant === undefined) uiBreak.clear();
    else uiBreak.delete(tenant);
  } else uiBreak.set(tenant ?? "*", mode);
  const now = [...uiBreak].map(([t, m]) => `${t}=${m}`).join(", ") || "off";
  res.type("text/plain").send(`ui-break: ${now}`);
});

app.get("/control/errors/:mode", (req, res) => {
  const mode = req.params.mode;
  if (mode !== "on" && mode !== "off" && mode !== "after-write") {
    res.status(400).type("text/plain").send("mode must be on, off or after-write");
    return;
  }
  errorMode = mode;
  res.type("text/plain").send(`errors: ${errorMode}`);
});

// Older failure-injection controls, shared across tenants. Until Step 3 they were registered AFTER
// the tenants, so tenant-a's auth gate redirected any cookie-less call (e.g. a test's plain
// fetch) to /login and the toggle silently never happened. session-timeout still clears
// TENANT_A's cookie specifically (its original, pre-multi-tenant behavior), read from the request.
app.get("/control/session-timeout", (req, res) => {
  const token = parseCookies(req.headers.cookie)[TENANT_A.cookieName];
  deleteSession(token);
  res.clearCookie(TENANT_A.cookieName);
  res.redirect(req.headers.referer ?? "/");
});

// Registered before /control/transient/:state, which would otherwise read "next" as "off".
app.get("/control/transient/next", (_req, res) => {
  transientNextArmed = true;
  res.type("text/plain").send("transient interstitial: next request");
});

// "off" also disarms a pending /control/transient/next, so a test's cleanup clears both.
app.get("/control/transient/:state", (req, res) => {
  transientEnabled = req.params.state === "on";
  if (!transientEnabled) transientNextArmed = false;
  res.type("text/plain").send(`transient interstitial: ${transientEnabled ? "on" : "off"}`);
});

app.get("/control/unexpected-dialog/:state", (req, res) => {
  unexpectedDialogEnabled = req.params.state === "on";
  res.type("text/plain").send(`unexpected dialog: ${unexpectedDialogEnabled ? "on" : "off"}`);
});

// Path-PREFIXED tenants must be mounted before the unprefixed one: app.use(router) with no path
// runs its middleware for every request (including /tenant-b/*), so if it were registered
// first, its own auth-gate would intercept and redirect /tenant-b/* requests before Express ever
// got to try tenant-b's router at all. Mounting prefixed tenants first means Express only falls
// through to the unprefixed (default) tenant for paths that don't match any prefix.
const prefixedTenants = TENANTS.filter((tenant) => tenant.pathPrefix);
const unprefixedTenants = TENANTS.filter((tenant) => !tenant.pathPrefix);
for (const tenant of prefixedTenants) {
  // mountRouter = app.use(prefix, router), plus the prefix recorded for the error handler's route pattern (D62).
  mountRouter(app, tenant.pathPrefix, createTenantRouter(tenant));
}
for (const tenant of unprefixedTenants) {
  app.use(createTenantRouter(tenant));
}

// Last: a login form, a memo and the bank's own errors are never logged, only a redacted summary on stderr
// (D62). The bank is "the legacy app", but in Compose its logs are the fleet's logs, so the rule holds here too.
app.use(redactingErrorHandler({ format: "html" }));

export default app;
