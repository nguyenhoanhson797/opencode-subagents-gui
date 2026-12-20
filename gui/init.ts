/**
 * The plugin's GUI part for OpenCode Desktop (Psychoscript, contract 1.22): the package's
 * `./gui-experimental` entry points at `./gui/plugin.toml`, and this window half contributes
 * a Subagents tab to a session's side panel (its launcher entry lives in the panel "+" menu),
 * commands that open it, and the Settings › Subagents page that creates, edits, overrides and
 * deletes Markdown agent files.
 *
 * Agent files are read and written only through the plugin's own server part over RPC
 * (`server-rpc`); the window never touches the disk. The effective agent list, the model
 * catalog and stopping a run go through the window's server API (`Server.RequestAsync`, plus
 * the app-held Sessions/Models services), which is what the declared `server-write`
 * capability covers.
 *
 * State lives in plain variables here; every mutation ends with `changed.Fire()`, and each
 * render wraps its tree in `view.Memo` keyed by that signal's version (plus prefs, session
 * and locale), so an unchanged frame costs no script call.
 */
import plugin from "@opencode/plugin";
import ui from "@opencode/ui";
import type {
  AgentDirs,
  AgentDraft,
  AgentFile,
  AgentListResult,
  AgentMode,
  AgentRemoveResult,
  AgentSaveResult,
  AgentScope,
  JsonValue,
  PermissionEffect,
  PermissionRule,
} from "../src/types.js";
import {
  formatAgo,
  formatContext,
  formatCost,
  formatElapsed,
  formatTokens,
  liveStatus,
  modelReference,
  shortModel,
  splitModel,
  statusKey,
  usageTotal,
} from "./format.js";

const RPC_ID = "opencode-subagents.rpc";
const PANEL_ID = "subagents";
const SETTINGS_PAGE_ID = "subagents";
const REFRESH_OPTIONS = ["0", "2", "3", "5", "10"] as const;

const MAINTENANCE = new Set(["compaction", "title", "summary"]);
const BUILTINS = new Set(["build", "plan", "general", "explore"]);
const MAX_CHILD_DEPTH = 4;
const MAX_CHILD_SESSIONS = 400;

const GREEN = ui.hex("#17a34a");
const FULL = ui.hex("#dc2626");

/** Mirrors of the value lists in `src/types.ts` (the window cannot load that module at runtime). */
const AGENT_MODES: readonly AgentMode[] = ["subagent", "primary", "all"];
const PERMISSION_EFFECTS: readonly PermissionEffect[] = ["allow", "ask", "deny"];

function emptyDraft(): AgentDraft {
  return {
    description: "",
    mode: "subagent",
    model: "",
    system: "",
    hidden: false,
    disabled: false,
    permissions: [],
    request: { headers: {} },
    extra: "",
  };
}

type Prefs = {
  panel: boolean;
  live: boolean;
  /** "global" or "project"; kept as a string so an older stored value falls back instead of rejecting. */
  defaultScope: string;
  /** "0" turns polling off; otherwise seconds between live reads. */
  refreshSeconds: string;
  showHidden: boolean;
};

const DEFAULT_PREFS: Prefs = {
  panel: true,
  live: true,
  defaultScope: "global",
  refreshSeconds: "3",
  showHidden: false,
};

/** An agent as OpenCode's server reports it (built-in, config-defined or from a file). */
type EffectiveAgent = {
  id: string;
  name?: string;
  description?: string;
  mode?: AgentMode;
  hidden?: boolean;
  color?: string;
  steps?: number;
  model?: { id: string; providerID: string; variant?: string };
  permissions?: PermissionRule[];
  request?: { headers?: Record<string, string>; body?: unknown };
};

/** One chat model OpenCode knows, as the picker needs it. */
type ModelRow = {
  providerID: string;
  modelID: string;
  name: string;
  providerName?: string;
  variants: string[];
  context: number;
  output: number;
};

type EditorSeed = {
  mode: "new" | "edit" | "override";
  scope: AgentScope;
  id: string;
  draft: AgentDraft;
  source?: AgentFile;
  effective?: EffectiveAgent;
  unknownKeys?: string[];
  parseError?: string;
  raw?: string;
};

type PermRow = { actionEd: Editor; resourceEd: Editor; effect: PermissionEffect };
type HeaderRow = { nameEd: Editor; valueEd: Editor };

type Editing = {
  seed: EditorSeed;
  scope: AgentScope;
  mode: AgentMode;
  modelRef: string;
  hidden: boolean;
  disabled: boolean;
  permRows: PermRow[];
  headerRows: HeaderRow[];
  errors: string[];
  saving: boolean;
  deleting: boolean;
  advancedOpen: boolean;
  initial: string;
};

const ID_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** RPC and server calls reject with a plain object rather than an Error, sometimes. */
function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null && "message" in error) {
    return String((error as { message: unknown }).message);
  }
  return String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (isRecord(value)) {
    for (const key of ["data", "items", "all"]) {
      const inner = value[key];
      if (Array.isArray(inner)) return inner;
    }
  }
  return [];
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value : value === undefined || value === null ? "" : String(value);
}

function numberOf(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

function normalizeId(value: string): string {
  return value
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\.\/+/, "")
    .replace(/\.md$/i, "")
    .replace(/\/+/g, "/")
    .replace(/^\/|\/$/g, "");
}

function validId(value: string): boolean {
  const id = normalizeId(value);
  if (!id) return false;
  const parts = id.split("/");
  return parts.length <= 6 && parts.every((part) => ID_SEGMENT.test(part));
}

function sameId(left: string, right: string): boolean {
  return normalizeId(left) === normalizeId(right);
}

function validModel(value: string): boolean {
  if (!value.trim()) return true;
  if (/\s/.test(value)) return false;
  const parsed = splitModel(value);
  return Boolean(parsed.providerID && parsed.modelID);
}

function matches(query: string, values: Array<string | undefined>): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return values.some((value) => value?.toLowerCase().includes(needle));
}

function cloneDraft(draft: AgentDraft): AgentDraft {
  return JSON.parse(JSON.stringify(draft)) as AgentDraft;
}

function draftFromEffective(agent: EffectiveAgent): AgentDraft {
  const model = agent.model
    ? modelReference(agent.model.providerID, agent.model.id, agent.model.variant)
    : "";
  const permissions: PermissionRule[] = (agent.permissions ?? [])
    .map((rule) => ({
      action: String(rule.action ?? ""),
      resource: String(rule.resource ?? ""),
      effect: rule.effect as PermissionEffect,
    }))
    .filter(
      (rule) =>
        rule.action &&
        rule.resource &&
        (rule.effect === "allow" || rule.effect === "ask" || rule.effect === "deny"),
    );

  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(agent.request?.headers ?? {})) {
    headers[name] = String(value);
  }

  const body = agent.request?.body as JsonValue | undefined;
  return {
    description: agent.description ?? "",
    mode: agent.mode ?? "subagent",
    model,
    system: "",
    ...(agent.steps ? { steps: agent.steps } : {}),
    ...(agent.color ? { color: agent.color } : {}),
    hidden: agent.hidden ?? false,
    disabled: false,
    permissions,
    request: { headers, ...(body !== undefined ? { body } : {}) },
    extra: "",
  };
}

function modelOf(agent: EffectiveAgent): string {
  if (!agent.model) return "";
  return shortModel(modelReference(agent.model.providerID, agent.model.id, agent.model.variant));
}

function normalizeAgent(raw: unknown): EffectiveAgent | undefined {
  if (!isRecord(raw)) return undefined;
  const id = textOf(raw.id ?? raw.name);
  if (!id) return undefined;
  let model: EffectiveAgent["model"];
  if (isRecord(raw.model)) {
    const providerID = textOf(raw.model.providerID ?? raw.model.providerId);
    const modelID = textOf(raw.model.id ?? raw.model.modelID ?? raw.model.modelId);
    if (providerID && modelID) {
      model = { id: modelID, providerID, variant: textOf(raw.model.variant) || undefined };
    }
  } else if (raw.providerID !== undefined || raw.modelID !== undefined) {
    const providerID = textOf(raw.providerID);
    const modelID = textOf(raw.modelID ?? raw.modelId);
    if (providerID && modelID) model = { id: modelID, providerID, variant: textOf(raw.variant) || undefined };
  }
  const permissions: PermissionRule[] = [];
  for (const rule of asArray(raw.permissions)) {
    if (!isRecord(rule)) continue;
    const effect = textOf(rule.effect);
    if (effect !== "allow" && effect !== "ask" && effect !== "deny") continue;
    permissions.push({ action: textOf(rule.action), resource: textOf(rule.resource), effect });
  }
  let request: EffectiveAgent["request"];
  if (isRecord(raw.request)) {
    const headers: Record<string, string> = {};
    if (isRecord(raw.request.headers)) {
      for (const [name, value] of Object.entries(raw.request.headers)) headers[name] = String(value);
    }
    request = { headers, ...(raw.request.body !== undefined ? { body: raw.request.body } : {}) };
  }
  const modeText = textOf(raw.mode);
  return {
    id,
    name: textOf(raw.name) || undefined,
    description: textOf(raw.description) || undefined,
    mode: modeText === "primary" || modeText === "all" ? modeText : modeText === "subagent" ? "subagent" : undefined,
    hidden: raw.hidden === true,
    color: textOf(raw.color) || undefined,
    steps: typeof raw.steps === "number" ? raw.steps : undefined,
    model,
    permissions,
    request,
  };
}

export default plugin.defineWindow((ctx) => {
  const { I18n, Server, Sessions, Models, Layout, Store, Toast, Dialog, Tabs, System } = ctx.services;
  const t = (key: string, args?: Record<string, unknown>) => I18n.T(key, args);

  const prefs = Store.Value<Prefs>("prefs", { ...DEFAULT_PREFS });
  const changed = ctx.CreateSignal();
  const LIVE_PAGE = 30;

  const getPrefs = (): Prefs => prefs.Get();
  const setPrefs = (patch: Partial<Prefs>) => {
    const next = { ...prefs.Get(), ...patch };
    if (JSON.stringify(next) !== JSON.stringify(prefs.Get())) prefs.Set(next);
  };
  const scopeOf = (p: Prefs): AgentScope => (p.defaultScope === "project" ? "project" : "global");
  const refreshOf = (p: Prefs): string =>
    (REFRESH_OPTIONS as readonly string[]).includes(p.refreshSeconds) ? p.refreshSeconds : "3";
  const refreshMsOf = (p: Prefs): number => {
    const seconds = Number(refreshOf(p));
    return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1_000) : 0;
  };

  // Fixed text fields, created once: search, and the editor's single-line fields and areas.
  const searchEd = ctx.CreateEditor("");
  const idEd = ctx.CreateEditor("");
  const descEd = ctx.CreateEditor("");
  const systemEd = ctx.CreateEditor("");
  const stepsEd = ctx.CreateEditor("");
  const colorEd = ctx.CreateEditor("");
  const bodyEd = ctx.CreateEditor("");

  /* ---------------- data ---------------- */

  const state = {
    files: undefined as AgentListResult["agents"] | undefined,
    dirs: undefined as AgentDirs | undefined,
    warnings: [] as string[],
    effective: [] as EffectiveAgent[],
    agentsLoading: false,
    agentsError: undefined as string | undefined,
    agentsDirectory: undefined as string | undefined,
    agentsLoaded: false,
    models: [] as ModelRow[],
    providerNames: new Map<string, string>(),
    modelsLoading: false,
    modelsError: undefined as string | undefined,
    modelsDirectory: undefined as string | undefined,
    modelsLoaded: false,
    editing: undefined as Editing | undefined,
    stoppingId: undefined as string | undefined,
    /** Tracker rows revealed so far; grows by LIVE_PAGE via scroll/load-more. */
    liveLimit: LIVE_PAGE,
  };

  let agentsSeq = 0;
  let modelsSeq = 0;

  async function rpc<T>(method: string, input: unknown, directory?: string): Promise<T> {
    const res = await Server.RpcAsync(RPC_ID, method, input, {
      ...(directory ? { directory } : {}),
      timeout: 30,
    });
    if (!res.ok) throw new Error(res.error ?? `RPC ${method} failed`);
    // The wire body wraps the method output (`{ output: ... }`); unwrap it centrally.
    const body = res.json as unknown;
    return (body && typeof body === "object" && "output" in body
      ? (body as { output: unknown }).output
      : body) as T;
  }

  // Which prefix reaches the server's HTTP API: "" when it is mounted at the
  // root, "/api" when the Desktop app serves it under /api. Discovered on the
  // first GET and reused (the desktop server answers unknown paths with the SPA).
  let apiPrefix: "" | "/api" = "";

  async function requestJson<T>(method: "GET" | "POST", path: string, directory?: string): Promise<T> {
    const send = (p: string) =>
      Server.RequestAsync(method, p, undefined, {
        ...(directory ? { directory } : {}),
        timeout: 30,
      });
    let res = await send(apiPrefix + path);
    const empty =
      !res.ok ||
      res.json === undefined ||
      (Array.isArray(res.json as unknown) && (res.json as unknown[]).length === 0);
    if (empty && method === "GET") {
      const alternate: "" | "/api" = apiPrefix === "" ? "/api" : "";
      const retry = await send(alternate + path);
      if (retry.ok && retry.json !== undefined) {
        apiPrefix = alternate;
        res = retry;
      }
    }
    if (!res.ok) throw new Error(res.error ?? res.text ?? `${method} ${path} failed`);
    return res.json as T;
  }

  function routedDirectory(): string | undefined {
    return Sessions.Routed()?.directory || undefined;
  }

  async function requestAgents(directory: string | undefined): Promise<EffectiveAgent[]> {
    const json = await requestJson<unknown>("GET", "/agent", directory);
    const out: EffectiveAgent[] = [];
    for (const raw of asArray(json)) {
      const agent = normalizeAgent(raw);
      if (agent) out.push(agent);
    }
    return out;
  }

  async function loadAgents(): Promise<void> {
    const mine = ++agentsSeq;
    state.agentsLoading = true;
    changed.Fire();
    const directory = routedDirectory();
    const [filesResult, effectiveResult] = await Promise.allSettled([
      rpc<AgentListResult>("list", directory ? { directory } : {}, directory),
      requestAgents(directory),
    ]);
    if (mine !== agentsSeq) return;
    if (filesResult.status === "fulfilled") {
      state.files = filesResult.value.agents;
      state.dirs = filesResult.value.dirs;
      state.warnings = filesResult.value.warnings;
      state.agentsError = undefined;
    } else {
      state.agentsError = errorText(filesResult.reason);
      state.files = undefined;
      state.dirs = undefined;
      state.warnings = [];
    }
    state.effective = effectiveResult.status === "fulfilled" ? effectiveResult.value : [];
    state.agentsDirectory = directory;
    state.agentsLoaded = true;
    state.agentsLoading = false;
    changed.Fire();
  }

  async function saveAgent(input: {
    scope: AgentScope;
    id: string;
    create: boolean;
    draft: AgentDraft;
  }): Promise<AgentSaveResult> {
    const directory = routedDirectory();
    const result = await rpc<AgentSaveResult>(
      "save",
      { ...input, ...(directory ? { directory } : {}) },
      directory,
    );
    await loadAgents();
    // The server's own list may not be scoped to the call's location. Trust the effective
    // agent list the window just read for this directory.
    const present = state.effective.some((agent) => sameId(agent.id, input.id));
    return present ? { ...result, listed: true, warning: undefined } : result;
  }

  async function removeAgent(input: { scope: AgentScope; id: string }): Promise<AgentRemoveResult> {
    const directory = routedDirectory();
    const result = await rpc<AgentRemoveResult>(
      "remove",
      { ...input, ...(directory ? { directory } : {}) },
      directory,
    );
    await loadAgents();
    const present = state.effective.some((agent) => sameId(agent.id, input.id));
    return present ? { ...result, listed: true } : { ...result, listed: false, warning: undefined };
  }

  function normalizeVariants(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    const out: string[] = [];
    for (const item of value) {
      const id = typeof item === "string" ? item : isRecord(item) ? textOf(item.id ?? item.name) : "";
      if (id && !out.includes(id)) out.push(id);
    }
    return out;
  }

  function normalizeModel(raw: unknown): ModelRow | undefined {
    if (!isRecord(raw)) return undefined;
    const providerID = textOf(raw.providerID ?? raw.providerId);
    const modelID = textOf(raw.id ?? raw.modelID ?? raw.modelId);
    if (!providerID || !modelID) return undefined;
    if (raw.enabled === false) return undefined;
    const type = textOf(raw.type);
    if (type && type !== "chat") return undefined;
    const limit = isRecord(raw.limit) ? raw.limit : undefined;
    return {
      providerID,
      modelID,
      name: textOf(raw.name) || modelID,
      providerName: textOf(raw.providerName) || undefined,
      variants: normalizeVariants(raw.variants),
      context: numberOf(limit?.context ?? raw.contextLimit),
      output: numberOf(limit?.output ?? raw.outputLimit),
    };
  }

  async function loadModels(): Promise<void> {
    const mine = ++modelsSeq;
    state.modelsLoading = true;
    changed.Fire();
    const directory = routedDirectory();

    let rows: ModelRow[] = [];
    const names = new Map<string, string>();
    let failure: string | undefined;

    try {
      const json = await requestJson<unknown>("GET", "/model", directory);
      for (const raw of asArray(json)) {
        const row = normalizeModel(raw);
        if (row) rows.push(row);
      }
    } catch (loadFailure) {
      failure = errorText(loadFailure);
    }

    try {
      const json = await requestJson<unknown>("GET", "/provider", directory);
      for (const raw of asArray(json)) {
        if (!isRecord(raw)) continue;
        const id = textOf(raw.id);
        const name = textOf(raw.name);
        if (id) names.set(id, name || id);
      }
    } catch {
      // Provider names are a nicety; the model list already carries some.
    }

    if (mine !== modelsSeq) return;

    if (rows.length === 0) {
      // Fall back to the host's catalog service (no variants or enabled flags there).
      rows = Models.List().map((entry) => {
        const info = Models.Get(entry.providerId, entry.modelId);
        return {
          providerID: entry.providerId,
          modelID: entry.modelId,
          name: entry.name || entry.modelId,
          providerName: entry.providerName ?? info.providerName,
          variants: [],
          context: info.contextLimit ?? 0,
          output: info.outputLimit ?? 0,
        };
      });
      for (const row of rows) {
        if (row.providerName && !names.has(row.providerID)) names.set(row.providerID, row.providerName);
      }
      if (rows.length > 0) failure = undefined;
    }

    rows.sort((left, right) =>
      left.providerID === right.providerID
        ? left.name.localeCompare(right.name)
        : left.providerID.localeCompare(right.providerID),
    );

    state.models = rows;
    state.providerNames = names;
    state.modelsError = rows.length > 0 ? undefined : failure;
    state.modelsDirectory = directory;
    state.modelsLoaded = true;
    state.modelsLoading = false;
    changed.Fire();
  }

  /** Agent files and models follow the routed session's folder; a new one reloads both. */
  function ensureAgents(directory: string | undefined) {
    const stale =
      !state.agentsLoaded || state.agentsDirectory !== directory || state.modelsDirectory !== directory;
    if (!stale || state.agentsLoading || state.modelsLoading) return;
    void loadAgents();
    void loadModels();
  }

  function providerName(providerID: string): string {
    return (
      state.providerNames.get(providerID) ??
      state.models.find((m) => m.providerID === providerID)?.providerName ??
      providerID
    );
  }

  function modelKeyOf(row: ModelRow): string {
    return `${row.providerID}/${row.modelID}`;
  }

  /* ---------------- shared bits ---------------- */

  const openPanel = (sessionId?: string) => {
    const id = sessionId ?? Sessions.Routed()?.id;
    if (!id) {
      Toast.Show({ title: t("toast.noSession") });
      return;
    }
    Layout.OpenPanel(PANEL_ID, { sessionId: id, mode: "select" });
  };

  const labelText = (value: string, required = false) =>
    ui.text(required ? `${value} *` : value, { size: 12, weight: "semibold" });
  const hintText = (value: string) => ui.text(value, { size: 11, color: "text-muted", wrap: true });

  function fieldBlock(
    label: string,
    required: boolean,
    hint: string | undefined,
    node: UiNode,
    grow = 1,
  ): UiNode {
    const children: UiNode[] = [labelText(label, required), node];
    if (hint) children.push(hintText(hint));
    return ui.col({ w: "full", grow, shrink: true, minW: 0, gap: 3, align: "stretch" }, children);
  }

  /**
   * One form row in the host's settings idiom: label and hint on the left, the
   * control in a fixed column on the right, so every control lines up vertically
   * (bare-looking selects included) and hints of different lengths do not push
   * the controls to different heights.
   */
  function formRow(
    label: string,
    required: boolean,
    hint: string | undefined,
    control: UiNode,
  ): UiNode {
    return ui.row({ w: "full", align: "center", gap: 20, py: 10 }, [
      ui.col({ grow: 1, shrink: true, minW: 0, gap: 2 }, [
        labelText(label, required),
        ...(hint ? [hintText(hint)] : []),
      ]),
      control,
    ]);
  }

  /**
   * A row whose control needs the full width (a multiline box): label and hint
   * on their own line, then the control spanning the card beneath them.
   */
  function formRowStacked(
    label: string,
    required: boolean,
    hint: string | undefined,
    control: UiNode,
  ): UiNode {
    return ui.col({ w: "full", gap: 6, py: 10 }, [
      ui.col({ w: "full", gap: 2 }, [
        labelText(label, required),
        ...(hint ? [hintText(hint)] : []),
      ]),
      control,
    ]);
  }

  /** A titled group of rows: section heading, then the rows split by hairlines. */
  function formSection(title: string, rows: UiNode[]): UiNode {
    const children: UiNode[] = [ui.text(title, { size: 12, weight: "semibold", color: "text-muted" })];
    rows.forEach((node, index) => {
      if (index > 0) children.push(ui.divider({}));
      children.push(node);
    });
    return cardFrame(children);
  }

  /* ---------------- live tracker ---------------- */

  type LiveRow = { session: Session; depth: number; running: boolean };

  function descendants(rootId: string, all: Session[]): LiveRow[] {
    const byParent = new Map<string, Session[]>();
    for (const session of all) {
      if (!session.parentId) continue;
      const list = byParent.get(session.parentId);
      if (list) list.push(session);
      else byParent.set(session.parentId, [session]);
    }
    const collected: Array<{ session: Session; depth: number }> = [];
    let frontier: Array<{ id: string; depth: number }> = [{ id: rootId, depth: 0 }];
    for (let depth = 1; depth <= MAX_CHILD_DEPTH && frontier.length > 0; depth += 1) {
      const next: Array<{ id: string; depth: number }> = [];
      for (const parent of frontier) {
        for (const child of byParent.get(parent.id) ?? []) {
          collected.push({ session: child, depth: parent.depth + 1 });
          next.push({ id: child.id, depth: parent.depth + 1 });
        }
      }
      frontier = next;
    }
    // Newest runs first, so a just-started subagent is always the top row.
    // Sort before capping: if the cap ever bites, the newest sessions survive,
    // not whichever the traversal happened to reach first.
    collected.sort(
      (a, b) =>
        (b.session.created ?? 0) - (a.session.created ?? 0) ||
        (b.session.updated ?? 0) - (a.session.updated ?? 0) ||
        b.session.id.localeCompare(a.session.id),
    );
    return collected.slice(0, MAX_CHILD_SESSIONS).map((entry) => ({
      ...entry,
      running: entry.session.busy === true || entry.session.status === "busy",
    }));
  }

  function liveRowsFor(props: PanelProps): LiveRow[] {
    const root = Sessions.Get(props.sessionId) ?? Sessions.Routed();
    const directory = root?.directory ?? props.directory;
    const all = Sessions.List(directory ? { directory } : undefined);
    return descendants(props.sessionId, all);
  }

  async function stopRow(session: Session): Promise<void> {
    if (state.stoppingId) return;
    state.stoppingId = session.id;
    changed.Fire();
    try {
      const res = await Server.RequestAsync("POST", `${apiPrefix}/session/${Server.EncodeUri(session.id)}/abort`, {}, {
        server: session.serverId,
        ...(session.directory ? { directory: session.directory } : {}),
        timeout: 30,
      });
      if (!res.ok) throw new Error(res.error ?? res.text ?? "abort failed");
      Toast.Show({ title: t("toast.stopped", { id: session.agent ?? session.id }) });
      changed.Fire();
    } catch (failure) {
      Toast.Show({
        title: t("toast.stopFailed", { message: errorText(failure) }),
        variant: "error",
      });
    } finally {
      state.stoppingId = undefined;
      changed.Fire();
    }
  }

  function openRow(session: Session) {
    Tabs.Open({ server: session.serverId, sessionId: session.id, focus: true });
  }

  function runRowNode(row: LiveRow, now: number): UiNode {
    const session = row.session;
    const status = liveStatus(session, row.running);
    const model =
      session.providerId && session.modelId
        ? shortModel(modelReference(session.providerId, session.modelId, session.variant))
        : "";
    const dot =
      row.running ? GREEN : status === "failed" ? FULL : ("text-muted" as const);
    const meta: UiNode[] = [
      ui.text(t(statusKey(status)), { size: 11, color: "text-muted" }),
      ...(model ? [ui.text(model, { size: 11, color: "text-muted", truncate: true })] : []),
      ui.text(`${formatTokens(I18n, usageTotal(session.usage))} tok`, {
        size: 11,
        color: "text-muted",
        tabular: true,
      }),
      ui.text(formatCost(I18n, session.cost), { size: 11, color: "text-muted", tabular: true }),
      ui.text(
        row.running
          ? formatElapsed(now - (session.created ?? now))
          : formatAgo(I18n, session.updated ?? 0, now),
        { size: 11, color: "text-muted", tabular: true },
      ),
    ];
    // No vertical padding of its own: the card's padding is the inset, and the
    // list's `gap` separates sessions from each other.
    return ui.col(
      { w: "full", gap: 4, pl: Math.max(0, row.depth - 1) * 10 },
      [
        ui.row({ w: "full", align: "center", gap: 7 }, [
          ui.box({ w: 7, h: 7, radius: 4, fill: dot }),
          ui.text(session.agent ?? t("panel.unknown"), {
            size: 13,
            weight: "semibold",
            shrink: true,
          }),
          ui.text(session.title ?? session.id, {
            size: 12,
            color: "text-muted",
            grow: 1,
            shrink: true,
            minW: 0,
            truncate: true,
          }),
          ...(row.running
            ? [
                ui.iconButton({
                  icon: "stop",
                  label: t("panel.live.stop"),
                  size: "small",
                  disabled: state.stoppingId === session.id,
                  onPress: () => void stopRow(session),
                }),
              ]
            : []),
          ui.iconButton({
            icon: "arrow-up-right",
            label: t("panel.live.open"),
            size: "small",
            onPress: () => openRow(session),
          }),
        ]),
        ui.row({ w: "full", gap: 10, wrap: true }, meta),
      ],
    );
  }

  /** A bordered card wrapper — the frame the old CSS card gave every section. */
  function cardFrame(children: UiNode[]): UiNode {
    return ui.frame(
      {
        w: "full",
        px: 10,
        py: 8,
        gap: 12,
        radius: 10,
        fill: "surface-1",
        border: "border-base",
        borderWidth: 0.5,
      },
      children,
    );
  }

  function panelBody(props: PanelProps) {
    const p = getPrefs();
    const now = System.Now();
    // liveRowsFor returns newest runs first, so a just-started subagent is
    // always the top row, in every placement.
    const rows = p.live ? liveRowsFor(props) : [];
    const running = rows.filter((row) => row.running).length;

    const children: UiNode[] = [
      ui.row({ w: "full", align: "start", gap: 8 }, [
        ui.col({ grow: 1, shrink: true, minW: 0, gap: 2 }, [
          ui.text(t("panel.title"), { size: 16, weight: "semibold" }),
          ui.text(
            t("panel.live.summary", { running: String(running), total: String(rows.length) }),
            { size: 12, color: "text-muted" },
          ),
        ]),
        ui.iconButton({
          icon: "refresh",
          label: t("panel.refresh"),
          onPress: () => changed.Fire(),
        }),
        ui.button({
          text: t("panel.manage"),
          icon: "edit",
          variant: "neutral",
          size: "small",
          onPress: () => Layout.OpenSettings(SETTINGS_PAGE_ID),
        }),
      ]),
    ];

    if (!p.live) {
      children.push(ui.text(t("panel.live.off"), { color: "text-muted", wrap: true }));
    } else if (rows.length === 0) {
      children.push(ui.text(t("panel.live.empty"), { color: "text-muted" }));
    } else {
      // Virtualized list in both placements (only visible rows are built, so
      // hundreds of sessions stay cheap), revealed a page at a time: scrolling
      // near the end or the button below reveals more. The side pane gives the
      // list a fixed height (pane height minus header/footer/card chrome) and
      // the list scrolls itself; on mobile the list has no scroll of its own
      // and sits in the panel's scrolling column instead.
      const isMobile = props.placement === "mobile";
      const visibleCount = Math.min(rows.length, Math.max(LIVE_PAGE, state.liveLimit));
      const remaining = rows.length - visibleCount;
      const ROW_HEIGHT = 46;
      const ROW_GAP = 12;
      const listMax = Math.max(120, props.height - 170 - (remaining > 0 ? 40 : 0));
      // Hug the content: a short run history gives a short card, and the list only
      // becomes as tall as the pane when there are enough rows to fill it.
      const listContent =
        visibleCount * ROW_HEIGHT + Math.max(0, visibleCount - 1) * ROW_GAP;
      const listHeight = Math.max(ROW_HEIGHT, Math.min(listMax, listContent));
      const growMore = () => {
        if (visibleCount < rows.length) {
          state.liveLimit = visibleCount + LIVE_PAGE;
          changed.Fire();
        }
      };
      const timeBucket = Math.floor(now / 60_000);
      children.push(
        cardFrame([
          ui.virtualList({
            w: "full",
            ...(isMobile ? {} : { h: listHeight }),
            count: visibleCount,
            estimatedRowHeight: ROW_HEIGHT,
            gap: 12,
            version: `${rows.length}:${visibleCount}:${rows[0]?.session.id ?? ""}:${rows[rows.length - 1]?.session.id ?? ""}`,
            rowVersions: rows
              .slice(0, visibleCount)
              .map((row) => `${row.session.version}:${timeBucket}`),
            scrollY: !isMobile,
            rowKey: (index) => rows[index]?.session.id ?? String(index),
            renderRow: (index) => {
              const row = rows[index];
              return row ? runRowNode(row, now) : ui.box({ w: "full", h: 0 });
            },
            onVisibleRows: (ev) => {
              if (ev.last !== undefined && ev.last >= visibleCount - 4) growMore();
            },
          }),
        ]),
      );
      if (remaining > 0) {
        children.push(
          ui.row({ w: "full", justify: "center" }, [
            ui.button({
              text: t("panel.live.loadMore", { count: String(remaining) }),
              variant: "neutral",
              size: "small",
              onPress: growMore,
            }),
          ]),
        );
      }
    }

    children.push(ui.text(t("panel.panelNote"), { color: "text-muted", size: 12, wrap: true }));

    return ui.col(
      {
        w: "full",
        h: "full",
        pad: 12,
        gap: 10,
        fill: "bg-base",
        scrollY: props.placement === "mobile",
      },
      children,
    );
  }

  /* ---------------- editor ---------------- */

  function snapshotOf(ed: Editing): string {
    return JSON.stringify({
      id: idEd.Text(),
      scope: ed.scope,
      mode: ed.mode,
      model: ed.modelRef,
      hidden: ed.hidden,
      disabled: ed.disabled,
      description: descEd.Text(),
      system: systemEd.Text(),
      steps: stepsEd.Text(),
      color: colorEd.Text(),
      body: bodyEd.Text(),
      headers: ed.headerRows.map((r) => [r.nameEd.Text(), r.valueEd.Text()]),
      permissions: ed.permRows.map((r) => [r.actionEd.Text(), r.resourceEd.Text(), r.effect]),
    });
  }

  function openEditor(seed: EditorSeed) {
    idEd.SetText(seed.id);
    descEd.SetText(seed.draft.description);
    systemEd.SetText(seed.draft.system);
    stepsEd.SetText(seed.draft.steps?.toString() ?? "");
    colorEd.SetText(seed.draft.color ?? "");
    bodyEd.SetText(
      seed.draft.request.body !== undefined ? JSON.stringify(seed.draft.request.body, null, 2) : "",
    );
    const ed: Editing = {
      seed,
      scope: seed.scope,
      mode: seed.draft.mode,
      modelRef: seed.draft.model,
      hidden: seed.draft.hidden,
      disabled: seed.draft.disabled,
      permRows: seed.draft.permissions.map((rule) => ({
        actionEd: ctx.CreateEditor(rule.action),
        resourceEd: ctx.CreateEditor(rule.resource),
        effect: rule.effect,
      })),
      headerRows: Object.entries(seed.draft.request.headers).map(([name, value]) => ({
        nameEd: ctx.CreateEditor(name),
        valueEd: ctx.CreateEditor(value),
      })),
      errors: [],
      saving: false,
      deleting: false,
      advancedOpen: false,
      initial: "",
    };
    ed.initial = snapshotOf(ed);
    state.editing = ed;
    changed.Fire();
  }

  function openNew() {
    openEditor({
      mode: "new",
      scope: routedDirectory() && scopeOf(getPrefs()) === "project" ? "project" : "global",
      id: "",
      draft: emptyDraft(),
    });
  }

  function openEdit(file: AgentFile) {
    openEditor({
      mode: "edit",
      scope: file.scope,
      id: file.id,
      draft: file.draft,
      source: file,
      unknownKeys: file.unknownKeys,
      ...(file.error ? { parseError: file.error, raw: file.raw } : {}),
    });
  }

  function openOverride(agent: EffectiveAgent) {
    openEditor({
      mode: "override",
      scope: routedDirectory() && scopeOf(getPrefs()) === "project" ? "project" : "global",
      id: agent.id,
      draft: draftFromEffective(agent),
      effective: agent,
    });
  }

  function requestNewAgent() {
    openNew();
    Layout.OpenSettings(SETTINGS_PAGE_ID);
  }

  function parsedBodyOf(text: string): { value?: JsonValue; error?: string } {
    const trimmed = text.trim();
    if (!trimmed) return { value: undefined };
    try {
      const value = JSON.parse(trimmed) as unknown;
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return { error: t("editor.error.body") };
      }
      return { value: value as JsonValue };
    } catch (failure) {
      return { error: t("editor.error.json", { message: errorText(failure) }) };
    }
  }

  function headerObjectOf(ed: Editing): Record<string, string> | undefined {
    const result: Record<string, string> = {};
    for (const row of ed.headerRows) {
      const name = row.nameEd.Text().trim();
      const value = row.valueEd.Text();
      if (!name && !value) continue;
      if (!name) return undefined;
      result[name] = value;
    }
    return result;
  }

  function stepsValueOf(): number | undefined {
    const text = stepsEd.Text().trim();
    if (!text) return undefined;
    const value = Number(text);
    if (!Number.isInteger(value) || value < 1 || value > 1000) return Number.NaN;
    return value;
  }

  function colorValueOf(): string | undefined {
    const text = colorEd.Text().trim();
    if (!text) return undefined;
    return /^#[0-9a-fA-F]{6}$/.test(text) ? text.toLowerCase() : text;
  }

  function conflictsOf(ed: Editing): { same?: AgentFile; other?: AgentFile } {
    if (!validId(idEd.Text())) return {};
    const normalized = normalizeId(idEd.Text());
    const files = state.files ?? [];
    return {
      same: files.find((file) => file.scope === ed.scope && file.id === normalized),
      other: files.find((file) => file.scope !== ed.scope && file.id === normalized),
    };
  }

  function validate(ed: Editing): string[] {
    const problems: string[] = [];
    if (!validId(idEd.Text())) problems.push(t("editor.error.id"));
    if (ed.mode !== "primary" && !descEd.Text().trim()) problems.push(t("editor.error.description"));
    if (!validModel(ed.modelRef)) problems.push(t("editor.error.model"));
    if (Number.isNaN(stepsValueOf())) problems.push(t("editor.error.steps"));
    const color = colorValueOf();
    if (color && !/^#[0-9a-f]{6}$/.test(color)) problems.push(t("editor.error.color"));
    const body = parsedBodyOf(bodyEd.Text());
    if (body.error) problems.push(body.error);
    if (headerObjectOf(ed) === undefined) problems.push(t("editor.error.header"));
    if (
      ed.permRows.some(
        (row) => !row.actionEd.Text().trim() || !row.resourceEd.Text().trim() || !row.effect,
      )
    ) {
      problems.push(t("editor.permission.invalid"));
    }
    if (ed.seed.mode !== "edit" && conflictsOf(ed).same) problems.push(t("editor.conflict.same"));
    return problems;
  }

  function payloadOf(ed: Editing): AgentDraft {
    const body = parsedBodyOf(bodyEd.Text());
    const color = colorValueOf();
    const steps = stepsValueOf();
    return {
      description: descEd.Text().trim(),
      mode: ed.mode,
      model: ed.modelRef.trim(),
      system: systemEd.Text(),
      ...(color ? { color } : {}),
      ...(steps !== undefined && !Number.isNaN(steps) ? { steps } : {}),
      hidden: ed.hidden,
      disabled: ed.disabled,
      permissions: ed.permRows.map((row) => ({
        action: row.actionEd.Text().trim(),
        resource: row.resourceEd.Text().trim(),
        effect: row.effect,
      })),
      request: {
        headers: headerObjectOf(ed) ?? {},
        ...(body.value !== undefined ? { body: body.value } : {}),
      },
      extra: ed.seed.draft.extra,
    };
  }

  async function saveEditor(ed: Editing): Promise<void> {
    if (ed.saving || ed.seed.parseError) return;
    const problems = validate(ed);
    ed.errors = problems;
    if (problems.length > 0) {
      changed.Fire();
      return;
    }
    const cleanId = normalizeId(idEd.Text());
    ed.saving = true;
    changed.Fire();
    try {
      const result = await saveAgent({
        scope: ed.scope,
        id: cleanId,
        create: ed.seed.mode !== "edit",
        draft: payloadOf(ed),
      });
      if (result.warning) {
        Toast.Show({
          title: result.listed ? t("toast.saved", { id: cleanId }) : t("toast.notListed"),
          description: result.warning,
          variant: result.listed ? "success" : "error",
          persistent: !result.listed,
        });
      } else {
        Toast.Show({ title: t("toast.saved", { id: cleanId }), variant: "success" });
      }
      state.editing = undefined;
    } catch (failure) {
      ed.errors = [t("toast.saveFailed", { message: errorText(failure) })];
    } finally {
      ed.saving = false;
      changed.Fire();
    }
  }

  function savedToast(id: string, result: AgentSaveResult | AgentRemoveResult) {
    if (result.warning) {
      Toast.Show({
        title: t("toast.deleted", { id }),
        description: result.warning,
        variant: result.listed ? "error" : "success",
        persistent: result.listed,
      });
    } else if (result.listed) {
      Toast.Show({ title: t("toast.stillListed", { id }), variant: "error" });
    } else {
      Toast.Show({ title: t("toast.deleted", { id }), variant: "success" });
    }
  }

  async function removeEditor(ed: Editing): Promise<void> {
    const source = ed.seed.source;
    if (!source || ed.deleting) return;
    const confirmed = await Dialog.ConfirmAsync({
      title: t("editor.delete.title"),
      body: t("editor.delete.description", { file: source.file }),
      confirmLabel: t("editor.delete.confirm"),
      destructive: true,
    });
    if (!confirmed) return;
    ed.deleting = true;
    changed.Fire();
    try {
      const result = await removeAgent({ scope: source.scope, id: source.id });
      savedToast(source.id, result);
      state.editing = undefined;
    } catch (failure) {
      Toast.Show({
        title: t("toast.removeFailed", { message: errorText(failure) }),
        variant: "error",
      });
    } finally {
      ed.deleting = false;
      changed.Fire();
    }
  }

  async function closeEditor(ed: Editing): Promise<void> {
    if (snapshotOf(ed) !== ed.initial) {
      const confirmed = await Dialog.ConfirmAsync({
        title: t("editor.unsaved.title"),
        body: t("editor.unsaved.description"),
        confirmLabel: t("editor.unsaved.discard"),
        destructive: true,
      });
      if (!confirmed) return;
    }
    state.editing = undefined;
    changed.Fire();
  }

  async function removeFile(file: AgentFile): Promise<void> {
    const confirmed = await Dialog.ConfirmAsync({
      title: t("editor.delete.title"),
      body: t("editor.delete.description", { file: file.file }),
      confirmLabel: t("editor.delete.confirm"),
      destructive: true,
    });
    if (!confirmed) return;
    try {
      const result = await removeAgent({ scope: file.scope, id: file.id });
      savedToast(file.id, result);
    } catch (failure) {
      Toast.Show({
        title: t("toast.removeFailed", { message: errorText(failure) }),
        variant: "error",
      });
    }
  }

  function editorActions(ed: Editing): UiNode {
    const buttons: UiNode[] = [
      ui.button({
        text: ed.saving ? t("editor.saving") : t("editor.save"),
        icon: "check",
        variant: "contrast",
        loading: ed.saving,
        disabled: Boolean(ed.seed.parseError),
        onPress: () => void saveEditor(ed),
      }),
      ui.button({
        text: t("editor.cancel"),
        icon: "close",
        variant: "neutral",
        onPress: () => void closeEditor(ed),
      }),
    ];
    if (ed.seed.source) {
      buttons.push(
        ui.button({
          text: t("editor.delete"),
          icon: "trash",
          variant: "danger",
          loading: ed.deleting,
          onPress: () => void removeEditor(ed),
        }),
      );
    }
    return ui.row({ w: "full", gap: 8, wrap: true }, buttons);
  }

  function editorHeader(ed: Editing): UiNode {
    const title =
      ed.seed.mode === "override"
        ? t("editor.override", { id: ed.seed.id })
        : ed.seed.mode === "new"
          ? t("editor.new")
          : t("editor.edit");
    return ui.row({ w: "full", align: "center", gap: 8 }, [
      ui.iconButton({
        icon: "arrow-left",
        label: t("editor.back"),
        size: "small",
        onPress: () => void closeEditor(ed),
      }),
      ui.text(title, { size: 15, weight: "semibold" }),
    ]);
  }

  function editorBody(ed: Editing): UiNode {
    const seed = ed.seed;
    const locked = seed.mode !== "new";

    if (seed.parseError) {
      const children: UiNode[] = [
        editorHeader(ed),
        ui.text(t("editor.parseError"), { color: "status-danger", wrap: true }),
        hintText(seed.parseError),
      ];
      if (seed.raw) {
        children.push(labelText(t("editor.raw")), ui.text(seed.raw, { size: 11, wrap: true }));
      }
      children.push(editorActions(ed));
      const [header, ...rest] = children;
      return ui.col({ w: "full", gap: 10 }, [header, cardFrame(rest)]);
    }

    const directory = routedDirectory();
    const projectAvailable = Boolean(directory);
    const errors = ed.errors;
    const conflicts = conflictsOf(ed);
    const parsed = splitModel(ed.modelRef);
    const selected = state.models.find((m) => modelKeyOf(m) === parsed.base);
    const variantIds = (() => {
      const ids = [...(selected?.variants ?? [])];
      if (parsed.variant && !ids.includes(parsed.variant)) ids.push(parsed.variant);
      return ids;
    })();
    const unlisted = parsed.base && !selected ? parsed.base : undefined;
    const bodyError = parsedBodyOf(bodyEd.Text()).error;
    const colorText = colorEd.Text().trim();
    const colorValid = /^#[0-9a-fA-F]{6}$/.test(colorText);

    const modelOptions: Array<{ value: string; label: string }> = [
      { value: "", label: t("editor.model.inherit") },
    ];
    if (unlisted) modelOptions.push({ value: unlisted, label: unlisted });
    for (const row of state.models) {
      const provider = providerName(row.providerID);
      modelOptions.push({
        value: modelKeyOf(row),
        label: row.name && provider !== row.providerID ? `${row.name} · ${provider}` : row.name || modelKeyOf(row),
      });
    }

    const scopeOptions: Array<{ value: string; label: string }> = [
      { value: "global", label: t("panel.scope.global") },
    ];
    if (projectAvailable || ed.scope === "project") {
      scopeOptions.push({ value: "project", label: t("panel.scope.project") });
    }

    const modelHint = selected
      ? t("editor.model.meta", {
          context: formatContext(I18n, selected.context),
          output: formatContext(I18n, selected.output),
          variants:
            selected.variants.length > 0
              ? t("editor.model.variants", { count: String(selected.variants.length) })
              : "",
        })
      : state.models.length === 0 && !state.modelsLoading
        ? t("editor.noModels")
        : t("editor.model.hint");

    const changeModel = (base: string) => {
      const current = splitModel(ed.modelRef);
      const keep =
        base === current.base && current.variant && variantIds.includes(current.variant)
          ? current.variant
          : "";
      const next = splitModel(base);
      ed.modelRef = base ? modelReference(next.providerID, next.modelID, keep || undefined) : "";
      changed.Fire();
    };
    const changeVariant = (variant: string) => {
      const current = splitModel(ed.modelRef);
      ed.modelRef = current.base
        ? modelReference(current.providerID, current.modelID, variant || undefined)
        : "";
      changed.Fire();
    };

    const permNodes: UiNode[] =
      ed.permRows.length === 0
        ? [hintText(t("editor.permissions.empty"))]
        : ed.permRows.map((row, index) =>
            ui.row({ w: "full", gap: 8, align: "center" }, [
              ui.field({
                key: `perm-action-${index}`,
                editor: row.actionEd,
                label: t("editor.permission.action"),
                placeholder: t("editor.permission.action"),
                grow: 1,
              }),
              ui.field({
                key: `perm-resource-${index}`,
                editor: row.resourceEd,
                label: t("editor.permission.resource"),
                placeholder: "*",
                grow: 1,
              }),
              ui.select({
                key: `perm-effect-${index}`,
                label: t("editor.permission.effect"),
                value: row.effect,
                options: PERMISSION_EFFECTS.map((effect) => ({
                  value: effect,
                  label: t(`editor.effect.${effect}`),
                })),
                onChange: (ev) => {
                  if (ev.value) {
                    row.effect = ev.value as PermissionEffect;
                    changed.Fire();
                  }
                },
              }),
              ui.iconButton({
                icon: "close",
                label: t("editor.permission.remove"),
                size: "small",
                onPress: () => {
                  ed.permRows.splice(index, 1);
                  changed.Fire();
                },
              }),
            ]),
          );

    const headerNodes: UiNode[] =
      ed.headerRows.length === 0
        ? [hintText(t("editor.headers.empty"))]
        : ed.headerRows.map((row, index) =>
            ui.row({ w: "full", gap: 8, align: "center" }, [
              ui.field({
                key: `hdr-name-${index}`,
                editor: row.nameEd,
                label: t("editor.header.name"),
                placeholder: t("editor.header.name"),
                grow: 1,
              }),
              ui.field({
                key: `hdr-value-${index}`,
                editor: row.valueEd,
                label: t("editor.header.value"),
                placeholder: t("editor.header.value"),
                grow: 2,
              }),
              ui.iconButton({
                icon: "close",
                label: t("editor.header.remove"),
                size: "small",
                onPress: () => {
                  ed.headerRows.splice(index, 1);
                  changed.Fire();
                },
              }),
            ]),
          );

    const advancedChildren: UiNode[] = [
      formSection(t("editor.section.limits"), [
        formRow(t("editor.steps"), false, t("editor.steps.hint"), ui.field({
          key: "field-steps",
          w: 120,
          editor: stepsEd,
          label: t("editor.steps"),
          placeholder: "8",
          invalid: errors.includes(t("editor.error.steps")),
        })),
        formRow(t("editor.color"), false, t("editor.color.hint"), ui.row({ gap: 8, align: "center" }, [
          ui.field({
            key: "field-color",
            w: 120,
            editor: colorEd,
            label: t("editor.color"),
            placeholder: "#ff6b6b",
            invalid: errors.includes(t("editor.error.color")),
          }),
          ui.box({
            w: 18,
            h: 18,
            radius: 4,
            fill: colorValid ? ui.hex(colorText) : ("surface-2" as const),
            border: "border-base",
            borderWidth: 0.5,
          }),
        ])),
        formRow(t("editor.hidden"), false, t("editor.hidden.hint"), ui.switch({
          key: "switch-hidden",
          label: t("editor.hidden"),
          checked: ed.hidden,
          onChange: (ev) => {
            ed.hidden = ev.checked ?? !ed.hidden;
            changed.Fire();
          },
        })),
        formRow(t("editor.disabled"), false, t("editor.disabled.hint"), ui.switch({
          key: "switch-disabled",
          label: t("editor.disabled"),
          checked: ed.disabled,
          onChange: (ev) => {
            ed.disabled = ev.checked ?? !ed.disabled;
            changed.Fire();
          },
        })),
      ]),
      cardFrame([
        ui.col({ w: "full", gap: 6 }, [
          ui.row({ w: "full", align: "center", gap: 8 }, [
            labelText(t("editor.permissions")),
            ui.spacer({ grow: 1 }),
            ui.button({
              text: t("editor.permissions.add"),
              icon: "plus",
              variant: "ghost",
              size: "small",
              onPress: () => {
                ed.permRows.push({
                  actionEd: ctx.CreateEditor("shell"),
                  resourceEd: ctx.CreateEditor("*"),
                  effect: "ask",
                });
                changed.Fire();
              },
            }),
          ]),
          hintText(t("editor.permissions.hint")),
          ...permNodes,
        ]),
        ui.divider({}),
        ui.col({ w: "full", gap: 6 }, [
          ui.row({ w: "full", align: "center", gap: 8 }, [
            labelText(t("editor.headers")),
            ui.spacer({ grow: 1 }),
            ui.button({
              text: t("editor.headers.add"),
              icon: "plus",
              variant: "ghost",
              size: "small",
              onPress: () => {
                ed.headerRows.push({ nameEd: ctx.CreateEditor(""), valueEd: ctx.CreateEditor("") });
                changed.Fire();
              },
            }),
          ]),
          hintText(t("editor.request.hint")),
          ...headerNodes,
        ]),
      ]),
      cardFrame([
        fieldBlock(t("editor.body"), false, t("editor.body.hint"), ui.field({
          key: "field-body",
          w: "full",
          editor: bodyEd,
          label: t("editor.body"),
          placeholder: '{\n  "temperature": 0.1\n}',
          multiline: true,
          mono: true,
          invalid: bodyError !== undefined,
        })),
      ]),
    ];
    if ((seed.unknownKeys?.length ?? 0) > 0) {
      advancedChildren.push(
        hintText(t("editor.extra.note", { keys: (seed.unknownKeys ?? []).join(", ") })),
      );
    }


    const children: UiNode[] = [editorHeader(ed)];

    if (errors.length > 0) {
      children.push(
        ui.col({ w: "full", gap: 3 }, [
          labelText(t("editor.error.summary")),
          ...errors.map((message) =>
            ui.text(message, { color: "status-danger", size: 12, wrap: true }),
          ),
        ]),
      );
    }

    children.push(
      formSection(t("editor.section.general"), [
        formRow(t("editor.id"), true, t("editor.id.hint"), ui.field({
          key: "field-id",
          w: 280,
          editor: idEd,
          label: t("editor.id"),
          disabled: locked,
          invalid: errors.includes(t("editor.error.id")),
        })),
        formRowStacked(t("editor.description"), true, t("editor.description.hint"), ui.field({
          key: "field-description",
          w: "full",
          editor: descEd,
          label: t("editor.description"),
          multiline: true,
          invalid: errors.includes(t("editor.error.description")),
        })),
        formRow(t("editor.scope"), false, t("editor.scope.hint"), ui.select({
          key: "select-scope",
          w: 280,
          label: t("editor.scope"),
          value: ed.scope,
          disabled: locked,
          options: scopeOptions,
          onChange: (ev) => {
            if (ev.value === "global" || ev.value === "project") {
              ed.scope = ev.value;
              changed.Fire();
            }
          },
        })),
        ...(conflicts.other
          ? [ui.text(t("editor.conflict.other"), { color: "text-muted", size: 12, wrap: true })]
          : []),
      ]),
      formSection(t("editor.section.model"), [
        formRow(t("editor.model"), false, modelHint, ui.select({
          key: "select-model",
          w: 280,
          label: t("editor.model"),
          value: parsed.base,
          options: modelOptions,
          onChange: (ev) => {
            if (ev.value !== undefined) changeModel(ev.value);
          },
        })),
        formRow(t("editor.variant"), false, state.modelsError, ui.select({
          key: "select-variant",
          w: 280,
          label: t("editor.variant"),
          value: parsed.variant,
          disabled: !parsed.base || variantIds.length === 0,
          options: [
            { value: "", label: t("editor.variant.default") },
            ...variantIds.map((variant) => ({ value: variant, label: variant })),
          ],
          onChange: (ev) => {
            if (ev.value !== undefined) changeVariant(ev.value);
          },
        })),
        formRow(t("editor.mode"), false, t("editor.mode.hint"), ui.select({
          key: "select-mode",
          w: 280,
          label: t("editor.mode"),
          value: ed.mode,
          options: AGENT_MODES.map((mode) => ({ value: mode, label: t(`editor.mode.${mode}`) })),
          onChange: (ev) => {
            if (ev.value) {
              ed.mode = ev.value as AgentMode;
              changed.Fire();
            }
          },
        })),
      ]),
      cardFrame([
        ui.col({ w: "full", gap: 5 }, [
          labelText(t("editor.system")),
          ui.field({
            key: "field-system",
            w: "full",
            editor: systemEd,
            label: t("editor.system"),
            multiline: true,
          }),
          hintText(t("editor.system.hint")),
        ]),
      ]),
      cardFrame(
        [
          ui.collapsible(
            {
              title: `${t("editor.advanced")} — ${t("editor.advanced.summary")}`,
              open: ed.advancedOpen,
              onToggle: () => {
                ed.advancedOpen = !ed.advancedOpen;
                changed.Fire();
              },
            },
            [ui.col({ w: "full", gap: 12 }, advancedChildren)],
          ),
        ],
      ),
      ui.row({ w: "full", gap: 8, wrap: true, align: "center" }, [
        ui.spacer({ grow: 1 }),
        editorActions(ed),
      ]),
    );

    const [header, ...form] = children;
    return ui.col({ w: "full", gap: 12 }, [header, ...form]);
  }

  /* ---------------- agent manager ---------------- */

  function managerFiles(): AgentFile[] {
    return state.files ?? [];
  }

  function visibleFiles(): AgentFile[] {
    const query = searchEd.Text();
    return managerFiles()
      .filter((file) => matches(query, [file.id, file.draft.description, file.draft.model, file.file]))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  function extraAgents(): EffectiveAgent[] {
    const query = searchEd.Text();
    const showHidden = getPrefs().showHidden;
    const fileIds = new Set(managerFiles().map((file) => file.id));
    return state.effective
      .filter((agent) => !fileIds.has(agent.id))
      .filter((agent) => !MAINTENANCE.has(agent.id))
      .filter((agent) => (agent.mode ?? "subagent") !== "primary")
      .filter((agent) => showHidden || !agent.hidden)
      .filter((agent) => matches(query, [agent.id, agent.name, agent.description, agent.model?.id]))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  function badge(text: string, variant: "neutral" | "accent" | "subtle" | "warning" | "danger" | "success", help?: string): UiNode {
    return ui.badge({ text, variant, ...(help ? { help } : {}) });
  }

  /** What the list says about an agent beyond its title and badges. */
  function agentFacts(draft: AgentDraft): string[] {
    const facts: string[] = [
      draft.model ? shortModel(draft.model) : t("panel.fact.inheritModel"),
    ];
    if (draft.steps) facts.push(t("panel.fact.steps", { count: String(draft.steps) }));
    if (draft.permissions.length > 0) {
      facts.push(t("panel.fact.permissions", { count: String(draft.permissions.length) }));
    }
    const headers = Object.keys(draft.request.headers ?? {}).length;
    if (headers > 0) facts.push(t("panel.fact.headers", { count: String(headers) }));
    if (draft.request.body !== undefined) facts.push(t("panel.fact.body"));
    return facts;
  }

  function effectiveFacts(agent: EffectiveAgent): string[] {
    const facts: string[] = [modelOf(agent) || t("panel.fact.inheritModel")];
    if (agent.steps) facts.push(t("panel.fact.steps", { count: String(agent.steps) }));
    if ((agent.permissions?.length ?? 0) > 0) {
      facts.push(t("panel.fact.permissions", { count: String(agent.permissions?.length) }));
    }
    return facts;
  }

  function agentCard(opts: {
    title: string;
    badges: UiNode[];
    description?: string;
    facts: string[];
    onOpen: () => void;
    onOverride?: () => void;
    onDelete?: () => void;
  }): UiNode {
    const main: UiNode[] = [
      ui.row({ w: "full", gap: 5, wrap: true, align: "center" }, [
        ui.text(opts.title, { size: 13, weight: "semibold", shrink: true }),
        ...opts.badges,
      ]),
    ];
    if (opts.description) {
      // Descriptions are prose; two lines are enough to recognize the agent.
      main.push(
        ui.text(opts.description, { size: 12, color: "text-muted", wrap: true, maxLines: 2 }),
      );
    }
    if (opts.facts.length > 0) {
      main.push(
        ui.row(
          { w: "full", gap: 10, wrap: true },
          opts.facts.map((fact, index) =>
            ui.row({ gap: 10, align: "center" }, [
              ...(index > 0 ? [ui.text("·", { size: 11, color: "text-muted" })] : []),
              ui.text(fact, { size: 11, color: "text-muted" }),
            ]),
          ),
        ),
      );
    }
    const actions: UiNode[] = [];
    if (opts.onOverride) {
      actions.push(
        ui.iconButton({
          icon: "plus",
          label: t("panel.override"),
          size: "small",
          onPress: opts.onOverride,
        }),
      );
    }
    if (opts.onDelete) {
      actions.push(
        ui.iconButton({
          icon: "trash",
          label: t("panel.remove"),
          size: "small",
          onPress: opts.onDelete,
        }),
      );
    }
    return ui.frame(
      { w: "full", px: 10, py: 8, radius: 8, fill: "surface-1", border: "border-base", borderWidth: 0.5 },
      [
        ui.row({ w: "full", gap: 8, align: "start" }, [
          ui.col(
            {
              grow: 1,
              shrink: true,
              minW: 0,
              gap: 2,
              role: "button",
              label: opts.title,
              onPress: opts.onOpen,
            },
            main,
          ),
          ...(actions.length > 0 ? [ui.row({ gap: 4, align: "center" }, actions)] : []),
        ]),
      ],
    );
  }

  function groupBlock(title: string, count: number, rows: UiNode[]): UiNode {
    return ui.col({ w: "full", gap: 6 }, [
      ui.row({ w: "full", align: "center", gap: 6 }, [
        ui.text(title, { size: 12, weight: "semibold", color: "text-muted" }),
        ui.text(String(count), { size: 11, color: "text-muted", tabular: true }),
      ]),
      ...rows,
    ]);
  }

  function managerBody(): UiNode {
    const query = searchEd.Text();
    const files = managerFiles();
    const visible = visibleFiles();
    const projectFiles = visible.filter((file) => file.scope === "project");
    const globalFiles = visible.filter((file) => file.scope === "global");
    const projectIds = new Set(files.filter((file) => file.scope === "project").map((file) => file.id));
    const extras = extraAgents();
    const total = files.length + extras.length;
    const filtered = visible.length + extras.length;

    const children: UiNode[] = [
      ui.row({ w: "full", align: "start", gap: 8 }, [
        ui.col({ grow: 1, shrink: true, minW: 0, gap: 2 }, [
          ui.text(t("panel.title"), { size: 16, weight: "semibold" }),
          ui.text(t("panel.count", { count: String(total) }), { size: 12, color: "text-muted" }),
        ]),
        ...(state.agentsLoading ? [ui.loader({ size: 12 })] : []),
        ui.iconButton({
          icon: "refresh",
          label: t("panel.refresh"),
          size: "small",
          disabled: state.agentsLoading,
          onPress: () => {
            void loadAgents();
            void loadModels();
          },
        }),
        ui.button({
          text: t("panel.new"),
          icon: "plus",
          variant: "contrast",
          size: "small",
          onPress: openNew,
        }),
      ]),
      ui.field({
        key: "field-search",
        w: "full",
        editor: searchEd,
        label: t("panel.search"),
        placeholder: t("panel.search.placeholder"),
        clearable: true,
      }),
    ];

    if (state.agentsError) {
      children.push(
        ui.text(t("panel.error.load", { message: state.agentsError }), {
          color: "status-danger",
          size: 12,
          wrap: true,
        }),
      );
    }
    for (const warning of state.warnings) {
      children.push(
        ui.text(t("panel.warning", { message: warning }), { color: "text-muted", size: 12, wrap: true }),
      );
    }

    if (state.agentsLoading && total === 0) {
      children.push(
        ui.row({ w: "full", align: "center", gap: 8 }, [
          ui.loader({ size: 12 }),
          ui.text(t("panel.loading"), { color: "text-muted" }),
        ]),
      );
    } else if (filtered === 0) {
      children.push(
        ui.text(query.trim() ? t("panel.empty.filtered") : t("panel.empty"), {
          color: "text-muted",
          wrap: true,
        }),
      );
    } else {
      if (projectFiles.length > 0) {
        children.push(
          groupBlock(
            t("panel.group.project"),
            projectFiles.length,
            projectFiles.map((file) =>
              agentCard({
                title: file.id,
                badges: [
                  badge(t("panel.group.project"), "accent"),
                  ...(file.draft.mode !== "subagent"
                    ? [badge(t(`editor.mode.${file.draft.mode}`), "neutral")]
                    : []),
                  ...(file.draft.hidden ? [badge(t("panel.badge.hidden"), "warning")] : []),
                  ...(file.draft.disabled ? [badge(t("panel.badge.disabled"), "danger")] : []),
                  ...(file.error ? [badge("!", "danger")] : []),
                ],
                description: file.draft.description || undefined,
                facts: agentFacts(file.draft),
                onOpen: () => openEdit(file),
                onDelete: () => void removeFile(file),
              }),
            ),
          ),
        );
      }
      if (globalFiles.length > 0) {
        children.push(
          groupBlock(
            t("panel.group.global"),
            globalFiles.length,
            globalFiles.map((file) =>
              agentCard({
                title: file.id,
                badges: [
                  badge(t("panel.group.global"), "neutral"),
                  ...(file.draft.mode !== "subagent"
                    ? [badge(t(`editor.mode.${file.draft.mode}`), "neutral")]
                    : []),
                  ...(file.draft.hidden ? [badge(t("panel.badge.hidden"), "warning")] : []),
                  ...(file.draft.disabled ? [badge(t("panel.badge.disabled"), "danger")] : []),
                  ...(projectIds.has(file.id)
                    ? [badge(t("panel.badge.override"), "warning", t("panel.shadowed"))]
                    : []),
                  ...(file.error ? [badge("!", "danger")] : []),
                ],
                description: file.draft.description || undefined,
                facts: agentFacts(file.draft),
                onOpen: () => openEdit(file),
                onDelete: () => void removeFile(file),
              }),
            ),
          ),
        );
      }
      if (extras.length > 0) {
        children.push(
          groupBlock(
            t("panel.group.builtin"),
            extras.length,
            extras.map((agent) =>
              agentCard({
                title: agent.name ?? agent.id,
                badges: [
                  badge(
                    BUILTINS.has(agent.id) ? t("panel.source.builtin") : t("panel.source.config"),
                    "subtle",
                  ),
                  ...(agent.mode && agent.mode !== "subagent"
                    ? [badge(t(`editor.mode.${agent.mode}`), "neutral")]
                    : []),
                  ...(agent.hidden ? [badge(t("panel.badge.hidden"), "warning")] : []),
                ],
                description: agent.description,
                facts: effectiveFacts(agent),
                onOpen: () => openOverride(agent),
                onOverride: () => openOverride(agent),
              }),
            ),
          ),
        );
      }
    }

    children.push(ui.text(t("panel.aiNote"), { color: "text-muted", size: 12, wrap: true }));

    if (state.dirs) {
      const dirs = state.dirs;
      const pathLines: UiNode[] = [
        labelText(t("panel.paths")),
        ui.text(t("panel.paths.global", { path: dirs.global }), {
          size: 12,
          color: "text-muted",
          wrap: true,
        }),
      ];
      if (dirs.project) {
        pathLines.push(
          ui.text(t("panel.paths.project", { path: dirs.project }), {
            size: 12,
            color: "text-muted",
            wrap: true,
          }),
        );
      } else {
        pathLines.push(ui.text(t("panel.noProject"), { size: 12, color: "text-muted", wrap: true }));
      }
      children.push(ui.col({ w: "full", gap: 2 }, pathLines));
    }

    return ui.col({ w: "full", gap: 10 }, children);
  }

  /* ---------------- settings page ---------------- */

  function pathsNode(): UiNode {
    const dirs = state.dirs;
    if (!dirs) {
      return ui.row({ align: "center", gap: 8 }, [
        ui.loader({ size: 12 }),
        ui.text(t("panel.loading"), { color: "text-muted", size: 12 }),
      ]);
    }
    const lines: UiNode[] = [
      ui.text(t("panel.paths.global", { path: dirs.global }), { size: 12, wrap: true }),
    ];
    if (dirs.project) {
      lines.push(ui.text(t("panel.paths.project", { path: dirs.project }), { size: 12, wrap: true }));
    } else {
      lines.push(ui.text(t("settings.data.noProject"), { color: "text-muted", size: 12, wrap: true }));
    }
    return ui.col({ w: "full", gap: 2 }, lines);
  }

  function settingsBody() {
    const p = getPrefs();
    // The editor is its own view: while it is open the page shows only it,
    // with the back arrow in its header returning to the list. The main page
    // (agent list, surfaces, defaults) is never mixed under it.
    if (state.editing) {
      return ui.col({ w: "full", pad: 16 }, [editorBody(state.editing)]);
    }
    return ui.col({ w: "full", pad: 16, gap: 20 }, [
      ui.col({ w: "full", gap: 10 }, [
        ui.text(t("settings.agents"), { size: 14, weight: "semibold" }),
        managerBody(),
      ]),
      ui.settingsList({ title: t("settings.section.surfaces") }, [
        ui.settingsRow(
          { id: "panel", title: t("settings.panel"), description: t("settings.panel.description") },
          ui.switch({
            key: "switch-panel",
            label: t("settings.panel"),
            checked: p.panel,
            onChange: (ev) => setPrefs({ panel: ev.checked ?? !p.panel }),
          }),
        ),
        ui.settingsRow(
          { id: "live", title: t("settings.live"), description: t("settings.live.description") },
          ui.switch({
            key: "switch-live",
            label: t("settings.live"),
            checked: p.live,
            disabled: !p.panel,
            onChange: (ev) => setPrefs({ live: ev.checked ?? !p.live }),
          }),
        ),
      ]),
      ui.settingsList({ title: t("settings.section.editor") }, [
        ui.settingsRow(
          {
            id: "defaultScope",
            title: t("settings.defaultScope"),
            description: t("settings.defaultScope.description"),
          },
          ui.select({
            key: "select-default-scope",
            label: t("settings.defaultScope"),
            value: scopeOf(p),
            options: [
              { value: "global", label: t("panel.scope.global") },
              { value: "project", label: t("panel.scope.project") },
            ],
            onChange: (ev) => {
              if (ev.value) setPrefs({ defaultScope: ev.value });
            },
          }),
        ),
        ui.settingsRow(
          {
            id: "refresh",
            title: t("settings.refresh"),
            description: t("settings.refresh.description"),
          },
          ui.select({
            key: "select-refresh",
            label: t("settings.refresh"),
            value: refreshOf(p),
            options: REFRESH_OPTIONS.map((value) => ({
              value,
              label:
                value === "0"
                  ? t("settings.refresh.off")
                  : t("settings.refresh.seconds", { count: value }),
            })),
            onChange: (ev) => {
              if (ev.value) setPrefs({ refreshSeconds: ev.value });
            },
          }),
        ),
        ui.settingsRow(
          {
            id: "showHidden",
            title: t("settings.showHidden"),
            description: t("settings.showHidden.description"),
          },
          ui.switch({
            key: "switch-show-hidden",
            label: t("settings.showHidden"),
            checked: p.showHidden,
            onChange: (ev) => setPrefs({ showHidden: ev.checked ?? !p.showHidden }),
          }),
        ),
      ]),
      ui.settingsList({ title: t("settings.section.data") }, [
        ui.settingsRow(
          { id: "paths", title: t("settings.data"), description: t("settings.data.description") },
          pathsNode(),
        ),
        ui.settingsRow({
          id: "privacy",
          title: t("settings.privacy"),
          description: t("settings.privacy.description"),
        }),
      ]),
    ]);
  }

  function editorVersions(): string {
    const ed = state.editing;
    if (!ed) return "";
    const versions: number[] = [
      idEd.Version(),
      descEd.Version(),
      systemEd.Version(),
      stepsEd.Version(),
      colorEd.Version(),
      bodyEd.Version(),
    ];
    for (const row of ed.permRows) versions.push(row.actionEd.Version(), row.resourceEd.Version());
    for (const row of ed.headerRows) versions.push(row.nameEd.Version(), row.valueEd.Version());
    return versions.join(",");
  }

  /* ---------------- contributions ---------------- */

  const handles: Contribution[] = [];
  function register() {
    for (const h of handles) h.Withdraw();
    handles.length = 0;

    handles.push(
      ctx.AddCommand({
        id: "subagents",
        title: t("command.open"),
        description: t("command.open.description"),
        keywords: "agents subagents subagent markdown model permissions review",
        featured: true,
        slash: { name: "subagents" },
        enabled: () => getPrefs().panel,
        run: () => openPanel(),
      }),
    );

    handles.push(
      ctx.AddCommand({
        id: "subagents-new",
        title: t("panel.new"),
        description: t("command.new.description"),
        keywords: "new agent subagent create",
        section: "session",
        run: () => requestNewAgent(),
      }),
    );

    handles.push(
      ctx.AddPanel({
        id: PANEL_ID,
        title: t("panel.title"),
        icon: "branch",
        width: 360,
        mobile: {
          title: t("panel.title"),
          order: 41,
          kind: "menu",
          icon: "branch",
        },
        enabled: () => getPrefs().panel,
        tabTitle: () => t("panel.title"),
        render: (view, props) => {
          const routed = Sessions.Get(props.sessionId);
          const version = [
            changed.Version(),
            prefs.Version(),
            props.sessionId,
            props.directory,
            `${props.width}`,
            I18n.Locale().id,
            view.dark ? "dark" : "light",
            routed?.version ?? "",
            Math.floor(System.Now() / 60_000),
          ].join(":");
          return view.Memo("subagents-panel", version, () => panelBody(props));
        },
      }),
    );

    // No session.panel menu item: AddPanel's own launcher already lists the tab in the
    // panel "+" menu and the New tab view; a second entry would duplicate it there.

    handles.push(
      ctx.AddSettingsPage({
        id: SETTINGS_PAGE_ID,
        icon: "branch",
        title: t("settings.title"),
        description: t("settings.description"),
        entries: [
          { id: "agents", title: t("settings.agents") },
          { id: "panel", title: t("settings.panel") },
          { id: "live", title: t("settings.live") },
          { id: "defaultScope", title: t("settings.defaultScope") },
          { id: "refresh", title: t("settings.refresh") },
          { id: "showHidden", title: t("settings.showHidden") },
          { id: "paths", title: t("settings.data") },
        ],
        render: (view) => {
          const directory = routedDirectory();
          ensureAgents(directory);
          const version = [
            changed.Version(),
            prefs.Version(),
            I18n.Locale().id,
            view.dark ? "dark" : "light",
            directory ?? "",
            searchEd.Version(),
            editorVersions(),
          ].join(":");
          return view.Memo("subagents-settings", version, () => settingsBody());
        },
      }),
    );
  }

  register();

  I18n.Changed.Connect(() => {
    register();
    changed.Fire();
  });

  prefs.Changed.Connect(() => {
    changed.Fire();
    tickHandle?.cancel();
    scheduleTick();
  });

  Sessions.RoutedChanged.Connect(() => changed.Fire());
  Sessions.Changed.Connect(() => changed.Fire());
  Models.Changed.Connect(() => void loadModels());
  Server.Connected.Connect(() => {
    void loadAgents();
    void loadModels();
  });

  // Refresh ticker: re-reads the live rows at the chosen interval (60 s when polling is off,
  // so elapsed times still advance). Session changes also redraw through Sessions.Changed.
  let tickHandle: TaskHandle | undefined;
  const scheduleTick = () => {
    const ms = refreshMsOf(getPrefs());
    tickHandle = task.delay(ms > 0 ? ms / 1_000 : 60, async () => {
      changed.Fire();
      scheduleTick();
    });
  };
  scheduleTick();

  ctx.Disposing.Connect(() => {
    tickHandle?.cancel();
  });
});
