/**
 * llama-swap model provider extension.
 *
 * Registers a "llama-swap" provider backed by a llama-swap server (https://github.com/mostlygeek/llama-swap).
 * The model catalog is discovered dynamically from the server's `GET /v1/models` endpoint via
 * `refreshModels`; a snapshot of the last successful catalog is persisted through pi's models-store
 * so startup model selection works offline.
 *
 * Configuration (in pi `settings.json`):
 *   "llamaSwap": {
 *     "url": "http://127.0.0.1:8080",              // plain text or "${ENV_VAR_NAME}"
 *     "apiKey": "sk-...",                          // plain text or "${ENV_VAR_NAME}"
 *     "providerId": "llama-swap",                  // optional override
 *     "includeUnloaded": true                      // default true; llama-swap auto-loads on request
 *   }
 *
 * Environment variables are accepted directly: `LLAMA_SWAP_URL` and `LLAMA_SWAP_API_KEY`
 * (used when settings.json does not define the key).
 *
 * Values may use the standard pi config-value syntax: plain text, "${ENV_VAR_NAME}"
 * (or bare "$ENV_VAR_NAME"), and "!command" output.
 *
 * Note: this is llama-swap, not llama.cpp. The built-in llama.cpp extension inspired the
 * refresh/persist pattern, but the /v1/models response shape differs (extra `meta.llamaswap`,
 * `status.value`, and `capabilities` fields; some entries carry no `architecture` at all).
 *
 * Reasoning support is discovered per model from the listing metadata llama-swap publishes
 * (`reasoning`, `reasoning_options`, `capabilities.effort`/`capabilities.thinking`,
 * `meta.llamaswap.reasoning`, `tags`, `supported_parameters`) and turned into pi's
 * `reasoning` + `thinkingLevelMap` model fields. See collectReasoning()/buildThinkingLevelMap()
 * for the name mapping.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isModelType } from "@earendil-works/pi-ai";

const DEFAULT_URL = "http://127.0.0.1:8080";
const DEFAULT_PROVIDER_ID = "llama-swap";

/** llama-swap reports the currently loaded model(s) in `status.value`. */
type SwapStatus = "loaded" | "loading" | "unloaded" | "sleeping" | "failed" | (string & {});

interface SwapModelArchitecture {
  input_modalities?: string[];
  output_modalities?: string[];
}

/** OpenRouter-shaped reasoning block: `mandatory` means the model always reasons. */
interface SwapReasoning {
  mandatory?: boolean;
  supported_efforts?: string[];
}

/** Vercel AI Gateway-shaped effort control. */
interface SwapReasoningOption {
  type?: string;
  values?: string[];
}

/** One Anthropic-shaped capability flag, e.g. `capabilities.effort.high`. */
interface SwapCapabilityFlag {
  supported?: boolean;
}

interface SwapCapabilities {
  /**
   * Anthropic-shaped per-level effort support. llama-swap only emits the keys
   * low/medium/high/max/xhigh here — there is no "minimal" entry — so treat the
   * presence of `supported: true` on a level as the signal, not the key set.
   */
  effort?: { supported?: boolean; [level: string]: SwapCapabilityFlag | boolean | undefined };
  thinking?: {
    supported?: boolean;
    types?: Record<string, SwapCapabilityFlag | undefined>;
  };
  reasoning?: boolean | { supported?: boolean; efforts?: string[]; reasoning_efforts?: string[] };
  reasoning_efforts?: string[];
}

interface SwapModel {
  id: string;
  object?: string;
  created?: number;
  owned_by?: string;
  architecture?: SwapModelArchitecture;
  capabilities?: SwapCapabilities;
  supported_parameters?: string[];
  context_length?: number;
  context_window?: number;
  reasoning?: SwapReasoning;
  reasoning_options?: SwapReasoningOption[];
  tags?: string[];
  meta?: {
    llamaswap?: {
      modelID?: string;
      type?: string;
      aliases?: string[];
      upstream?: string;
      reasoning?: { supported?: boolean; efforts?: string[] };
      reasoning_efforts?: string[];
    };
    n_ctx?: number;
  };
  status?: {
    value?: SwapStatus;
  };
}

interface SwapConfig {
  url?: string;
  apiKey?: string;
  providerId?: string;
  includeUnloaded?: boolean;
}

// ---------------------------------------------------------------------------
// Config value resolution (plain text, "${ENV_VAR_NAME}", "$ENV_VAR_NAME", "!command")
// ---------------------------------------------------------------------------

const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

interface EnvPart {
  name: string;
}

/** Split a config value into literal and env-var reference parts, like pi's resolve-config-value. */
function parseTemplate(value: string): Array<{ type: "literal"; value: string } | EnvPart> {
  const parts: Array<{ type: "literal"; value: string } | EnvPart> = [];
  let index = 0;
  while (index < value.length) {
    const dollar = value.indexOf("$", index);
    if (dollar < 0) {
      parts.push({ type: "literal", value: value.slice(index) });
      break;
    }
    const literal = value.slice(index, dollar);
    if (literal) parts.push({ type: "literal", value: literal });
    const next = value[dollar + 1];
    if (next === "$" || next === "!") {
      parts.push({ type: "literal", value: next });
      index = dollar + 2;
      continue;
    }
    if (next === "{") {
      const end = value.indexOf("}", dollar + 2);
      if (end < 0) {
        parts.push({ type: "literal", value: "$" });
        index = dollar + 1;
        continue;
      }
      const name = value.slice(dollar + 2, end);
      if (ENV_VAR_NAME_RE.test(name)) parts.push({ type: "env", name });
      else parts.push({ type: "literal", value: value.slice(dollar, end + 1) });
      index = end + 1;
      continue;
    }
    const match = value.slice(dollar + 1).match(/^[A-Za-z_][A-Za-z0-9_]*/);
    if (match) {
      parts.push({ type: "env", name: match[0] });
      index = dollar + 1 + match[0].length;
      continue;
    }
    parts.push({ type: "literal", value: "$" });
    index = dollar + 1;
  }
  return parts;
}

async function execConfigValue(value: string, description: string): Promise<string> {
  const { execSync } = await import("node:child_process");
  const command = value.startsWith("!") ? value.slice(1).trim() : value;
  try {
    return execSync(command, { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch (error) {
    throw new Error(`llama-swap: failed to resolve ${description} via command: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Resolve a config value: "!command" output, otherwise a template with env references expanded. */
async function resolveConfigValue(value: string, description: string): Promise<string> {
  if (value.startsWith("!")) return execConfigValue(value, description);
  const parts = parseTemplate(value);
  if (parts.every((part) => part.type === "literal")) return parts.map((p) => p.value).join("");
  let result = "";
  for (const part of parts) {
    if (part.type === "literal") {
      result += part.value;
      continue;
    }
    const resolved = process.env[part.name];
    if (resolved === undefined) {
      throw new Error(`llama-swap: environment variable "${part.name}" is not set (needed for ${description})`);
    }
    result += resolved;
  }
  return result;
}

// ---------------------------------------------------------------------------
// URL helpers
// ---------------------------------------------------------------------------

/** Accept a server root with or without a trailing /v1 (or /v1/); normalize to the server root. */
function normalizeServerUrl(value: string): string {
  const url = new URL(value.trim());
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`llama-swap: server URL must use http or https, got "${url.protocol}"`);
  }
  url.hash = "";
  url.search = "";
  url.pathname = url.pathname.replace(/\/+$/u, "").replace(/\/v1$/u, "") || "/";
  return url.toString().replace(/\/$/u, "");
}

function modelsUrl(serverUrl: string): string {
  return `${normalizeServerUrl(serverUrl)}/v1/models`;
}

// ---------------------------------------------------------------------------
// Catalog mapping: llama-swap /v1/models -> pi model configs
// ---------------------------------------------------------------------------

const DEFAULT_CONTEXT_WINDOW = 4096;

/**
 * Only keep models that generate text: llama-swap reports output modalities in
 * `architecture.output_modalities` (e.g. ["text"], ["image"] for image generators).
 * Entries without architecture (e.g. whisper speech-to-text) are excluded since
 * they cannot produce text completions.
 */
function isTextGenerator(model: SwapModel): boolean {
  return model.architecture?.output_modalities?.includes("text") ?? false;
}

function contextWindowOf(model: SwapModel): number {
  const value = model.context_window ?? model.context_length ?? model.meta?.n_ctx;
  return typeof value === "number" && value > 0 ? value : DEFAULT_CONTEXT_WINDOW;
}

/** Deep-compare two model lists by id so we only notify when the catalog genuinely changed. */
function catalogsEqual(
  previous: readonly Record<string, unknown>[] | undefined,
  next: readonly Record<string, unknown>[],
): boolean {
  if (!previous || previous.length !== next.length) return false;
  const byId = new Map(previous.map((model) => [String(model.id), model]));
  return next.every((model) => JSON.stringify(byId.get(String(model.id))) === JSON.stringify(model));
}

// ---------------------------------------------------------------------------
// Reasoning capability mapping: llama-swap listing metadata -> pi model fields
// ---------------------------------------------------------------------------

/** pi's thinking levels, in ascending order (pi's ModelThinkingLevel). */
const PI_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
type PiThinkingLevel = (typeof PI_THINKING_LEVELS)[number];

/**
 * Effort names that mean "no reasoning" on the wire. llama-swap (following OpenRouter)
 * spells it "none", while pi calls the level "off"; Anthropic-shaped listings say
 * "disabled". All of them normalize to pi's "off".
 */
const OFF_ALIASES = new Set(["none", "off", "disabled", "disable", "no_think"]);

/** Wire string a server uses for "reasoning off"; pi sends this value, not "off". */
const OFF_WIRE_VALUE = "none";

/**
 * Fallback for models whose listing carries no reasoning metadata at all: offer every pi
 * level and send the level name unchanged, except "off" which goes out as "none" because
 * OpenAI-compatible servers reject a literal "off". Models that do advertise levels get an
 * exact map from buildThinkingLevelMap() instead.
 */
const THINKING_LEVEL_PASSTHROUGH: Record<string, string> = {
  off: OFF_WIRE_VALUE,
  minimal: "minimal",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

/** Normalize one advertised effort name to a pi thinking level, or undefined if unknown. */
function toPiThinkingLevel(value: unknown): PiThinkingLevel | undefined {
  if (typeof value !== "string") return undefined;
  const name = value.trim().toLowerCase();
  if (!name) return undefined;
  if (OFF_ALIASES.has(name)) return "off";
  return (PI_THINKING_LEVELS as readonly string[]).includes(name) ? (name as PiThinkingLevel) : undefined;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

interface ReasoningInfo {
  /**
   * Whether the listing said anything at all about reasoning. llama-swap omits every
   * reasoning field for models it cannot classify, so "no metadata" must not be read as
   * "no reasoning" — those models keep the permissive passthrough mapping.
   */
  known: boolean;
  /** Whether the model reasons at all. */
  supported: boolean;
  /** Whether reasoning is mandatory, i.e. cannot be turned off. */
  mandatory: boolean;
  /**
   * Whether `capabilities.thinking.types.disabled` explicitly says reasoning can be
   * switched off.
   */
  disableable: boolean | undefined;
  /**
   * Whether an OpenRouter-style `supported_efforts` list was published. Only that shape
   * enumerates "none", so its omission is meaningful; the Anthropic-shaped effort block
   * structurally has no "none" key and must not be read as "off unavailable".
   */
  effortListExplicit: boolean;
  /** Advertised levels keyed by pi level, valued with the exact wire spelling. */
  levels: Map<PiThinkingLevel, string>;
  /**
   * True when at least one advertised name mapped to a pi level, i.e. the listing really
   * enumerated efforts rather than only flipping a support flag. Absence of a level in
   * such a list means "unsupported" (null); absence without a list means "unknown".
   */
  hasLevelList: boolean;
}

/**
 * Collect reasoning metadata from every shape llama-swap may publish. The shapes are
 * redundant copies of the same capability, so union them; a level is offered only when
 * some shape advertises it.
 */
function collectReasoning(model: SwapModel): ReasoningInfo {
  const levels = new Map<PiThinkingLevel, string>();
  let known = false;
  let supported = false;
  let mandatory = false;
  let disableable: boolean | undefined;
  let effortListExplicit = false;

  const addEfforts = (values: unknown) => {
    for (const value of stringList(values)) {
      const level = toPiThinkingLevel(value);
      // Keep the server's own spelling so we send back exactly what it advertised.
      if (level && !levels.has(level)) levels.set(level, value.trim());
    }
  };

  // OpenRouter shape.
  if (model.reasoning) {
    known = true;
    supported = true;
    mandatory = model.reasoning.mandatory === true;
    effortListExplicit = stringList(model.reasoning.supported_efforts).length > 0;
    addEfforts(model.reasoning.supported_efforts);
  }
  // Vercel AI Gateway shape.
  for (const option of model.reasoning_options ?? []) {
    if (option?.type !== "effort") continue;
    known = true;
    supported = true;
    addEfforts(option.values);
  }
  // llama-swap's own metadata block.
  const swapReasoning = model.meta?.llamaswap?.reasoning;
  if (swapReasoning) known = true;
  if (swapReasoning?.supported === true) supported = true;
  addEfforts(swapReasoning?.efforts);
  addEfforts(model.meta?.llamaswap?.reasoning_efforts);

  // Anthropic-shaped capabilities.
  const capabilities = model.capabilities;
  const effortCaps = capabilities?.effort;
  if (effortCaps) known = true;
  if (effortCaps?.supported === true) supported = true;
  if (effortCaps) {
    for (const [key, value] of Object.entries(effortCaps)) {
      if (key === "supported" || typeof value !== "object" || value === null || value.supported !== true) continue;
      const level = toPiThinkingLevel(key);
      if (!level || levels.has(level)) continue;
      levels.set(level, key);
    }
  }
  const thinkingCaps = capabilities?.thinking;
  if (thinkingCaps) known = true;
  if (thinkingCaps?.supported === true) supported = true;
  // `thinking.types.disabled` mirrors `reasoning.mandatory` from the other direction.
  const disabledSupported = thinkingCaps?.types?.disabled?.supported;
  if (typeof disabledSupported === "boolean") {
    disableable = disabledSupported;
    if (!disabledSupported) mandatory = true;
  }
  const capabilitiesReasoning = capabilities?.reasoning;
  if (capabilitiesReasoning !== undefined) known = true;
  if (capabilitiesReasoning === true) supported = true;
  else if (typeof capabilitiesReasoning === "object" && capabilitiesReasoning !== null) {
    if (capabilitiesReasoning.supported === true) supported = true;
    addEfforts(capabilitiesReasoning.efforts);
    addEfforts(capabilitiesReasoning.reasoning_efforts);
  }
  if (capabilities?.reasoning_efforts !== undefined) known = true;
  addEfforts(capabilities?.reasoning_efforts);

  // Generic hints.
  if ((model.tags ?? []).some((tag) => typeof tag === "string" && tag.trim().toLowerCase() === "reasoning")) {
    known = true;
    supported = true;
  }
  if ((model.supported_parameters ?? []).some((param) => typeof param === "string" && /^(reasoning|reasoning_effort)$/i.test(param.trim()))) {
    known = true;
    supported = true;
  }
  if (levels.size > 0) {
    known = true;
    supported = true;
  }

  // A list that yielded nothing recognizable carries no level information.
  const hasLevelList = levels.size > 0;

  return {
    known,
    supported,
    mandatory,
    disableable,
    effortListExplicit: effortListExplicit && hasLevelList,
    levels,
    hasLevelList,
  };
}

/**
 * Build pi's `thinkingLevelMap` from the advertised levels.
 *
 * Name mapping: pi's "off" level is spelled "none" on the wire (llama-swap/OpenRouter),
 * "disabled" in Anthropic-shaped listings; we echo whichever spelling the server used and
 * fall back to "none". Every other level keeps its own name.
 *
 * Unsupported levels are set to null so pi hides them instead of sending a value the
 * server would reject. When the server publishes no effort list at all we leave the
 * middle levels undefined (pi's defaults) and only pin "off". Returns undefined when the
 * listing said nothing about reasoning, or when reasoning is unsupported; the caller then
 * uses THINKING_LEVEL_PASSTHROUGH or omits the map.
 */
function buildThinkingLevelMap(info: ReasoningInfo): Record<string, string | null> | undefined {
  if (!info.known) return undefined; // caller falls back to the passthrough map
  if (!info.supported) return undefined;
  const map: Record<string, string | null> = {};
  for (const level of PI_THINKING_LEVELS) {
    const wire = info.levels.get(level);
    if (level === "off") {
      if (wire !== undefined) map.off = wire; // echo the server's spelling verbatim
      else if (info.mandatory || info.disableable === false) map.off = null;
      else if (info.effortListExplicit) map.off = null; // list published without "none"
      else map.off = OFF_WIRE_VALUE; // nothing says "off" is unavailable
      continue;
    }
    if (wire !== undefined) {
      // Echo the server's own spelling back verbatim.
      map[level] = wire;
    } else if (info.hasLevelList) {
      map[level] = null;
    }
    // Without an effort list the remaining levels stay undefined: pi falls back to its
    // defaults and sends the level name unchanged.
  }
  return map;
}

/** Map one llama-swap entry to a pi-ai chat model config. */
function toModelConfig(model: SwapModel, serverUrl: string, providerId: string): Record<string, unknown> {
  const input = model.architecture?.input_modalities?.includes("image") ? ["text", "image"] : ["text"];
  const contextWindow = contextWindowOf(model);
  const loaded = model.status?.value === "loaded";
  const loadedNote = loaded ? " (loaded)" : "";
  const reasoning = collectReasoning(model);
  // No reasoning metadata at all: keep offering every level (previous behavior) rather
  // than guessing that an unadvertised model cannot reason.
  const reasoningSupported = reasoning.known ? reasoning.supported : true;
  const thinkingLevelMap =
    buildThinkingLevelMap(reasoning) ?? (reasoningSupported ? { ...THINKING_LEVEL_PASSTHROUGH } : undefined);

  return {
    id: model.id,
    name: `${model.id} (llama-swap)${loadedNote}`,
    provider: providerId,
    api: "openai-completions",
    baseUrl: `${serverUrl}/v1`,
    reasoning: reasoningSupported,
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    input,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens: contextWindow,
    compat: {
      supportsStore: false,
      // Only send reasoning_effort to servers that actually advertised effort support.
      supportsReasoningEffort: reasoningSupported,
      supportsUsageInStreaming: true,
      supportsStrictMode: false,
      maxTokensField: "max_tokens",
    },
  };
}

// ---------------------------------------------------------------------------
// Settings reading
// ---------------------------------------------------------------------------

/**
 * Read the "llamaSwap" settings key directly from disk.
 *
 * pi.getSettings() cannot be called inside the extension factory: action methods are
 * throwing stubs until the runtime is bound after loading finishes, so calling it there
 * fails the whole extension load. A synchronous read of the settings files is safe.
 * Project settings override global settings, mirroring pi's own merge order.
 */
function readSettingsJson(path: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {}; // missing or malformed settings file: fall back to env vars/defaults
  }
}

function loadLlamaSwapConfig(): SwapConfig {
  const globalSettings = readSettingsJson(join(getAgentDir(), "settings.json"));
  const projectSettings = readSettingsJson(join(process.cwd(), CONFIG_DIR_NAME, "settings.json"));
  const merged: unknown = { ...(globalSettings.llamaSwap as object | undefined), ...(projectSettings.llamaSwap as object | undefined) };
  return merged && typeof merged === "object" ? (merged as SwapConfig) : {};
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

export default function (pi: ExtensionAPI) {
  const config = loadLlamaSwapConfig();
  let providerId = DEFAULT_PROVIDER_ID;
  let serverUrl = ""; // raw config value; resolved lazily at fetch time
  let apiKey = ""; // raw config value; may be "${VAR}" or "plain"
  let lastRefreshAt = 0;

  // Precedence: settings.json (llamaSwap.url / llamaSwap.apiKey) > env vars > defaults.
  const urlSetting = config.url?.trim();
  if (urlSetting) {
    serverUrl = urlSetting;
  } else {
    serverUrl = process.env.LLAMA_SWAP_URL?.trim() || DEFAULT_URL;
  }
  const keySetting = config.apiKey?.trim();
  if (keySetting) {
    apiKey = keySetting;
  } else {
    apiKey = process.env.LLAMA_SWAP_API_KEY?.trim() || "";
  }
  if (config.providerId?.trim()) providerId = config.providerId.trim();
  const includeUnloaded = config.includeUnloaded !== false;

  const resolvedUrl = () => resolveConfigValue(serverUrl, "llama-swap URL");

  async function fetchCatalog(signal: AbortSignal): Promise<SwapModel[]> {
    const url = await resolvedUrl();
    const headers: Record<string, string> = { accept: "application/json" };
    if (apiKey) {
      const key = await resolveConfigValue(apiKey, "llama-swap API key");
      if (key) headers.authorization = `Bearer ${key}`;
    }
    let response: Response;
    try {
      response = await fetch(modelsUrl(url), { headers, signal });
    } catch (error) {
      if (signal.aborted) throw error;
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`llama-swap: could not reach server at ${url}: ${detail}`);
    }
    if (!response.ok) {
      throw new Error(`llama-swap: GET ${url} returned HTTP ${response.status}`);
    }
    const payload = (await response.json()) as { data?: unknown };
    if (!Array.isArray(payload.data)) {
      throw new Error("llama-swap: server returned an invalid model catalog (missing data[])");
    }
    return payload.data as SwapModel[];
  }

  pi.registerProvider(providerId, {
    name: "llama-swap",
    api: "openai-completions",
    // apiKey is a template string; pi resolves "${VAR}"/"!command" values itself.
    ...(apiKey ? { apiKey } : {}),

    async refreshModels(context) {
      // Offline phase: restore the persisted snapshot. The extension (legacy) form exposes
      // models through the refreshModels RETURN VALUE; publishing to the store alone does not
      // populate the in-memory list. Snapshots persisted by older versions lack the provider
      // field; accept those too.
      if (!context.allowNetwork) {
        if (!context.stored) return;
        const restored = context.stored.models.filter(
          (model) => (model.provider === providerId || model.provider === undefined) && isModelType(model, "chat"),
        );
        return restored.length > 0 ? restored : undefined;
      }
      if (context.signal.aborted) return;

      const catalog = await fetchCatalog(context.signal);
      if (context.signal.aborted) return;

      const url = await resolvedUrl();
      const mapped = catalog
        .filter((model) => model.id && isTextGenerator(model) && (includeUnloaded || model.status?.value === "loaded"))
        .map((model) => toModelConfig(model, url, providerId));
      const changed = !catalogsEqual(context.stored?.models, mapped);
      lastRefreshAt = Date.now();
      const published = await context.publish({ persist: { models: mapped, checkedAt: lastRefreshAt } });
      // Only announce when the persisted catalog actually changed; stay silent otherwise.
      if (changed && published && notifyCacheUpdate) {
        notifyCacheUpdate(mapped.length);
      }
      return mapped;
    },
  });

  // Captured from session_start; refreshModels' context carries no UI channel. Refreshes that
  // complete before session_start persist silently (there is no UI to notify yet).
  let notifyCacheUpdate: ((count: number) => void) | undefined;
  pi.on("session_start", async (_event, ctx) => {
    notifyCacheUpdate = (count) => ctx.ui.notify(`llama-swap: model catalog updated (${count} models)`, "info");
    const note = config.url || config.apiKey
      ? `llama-swap provider registered (${providerId})`
      : `llama-swap provider registered (${providerId}) at ${serverUrl}; set "llamaSwap" in settings.json or LLAMA_SWAP_URL/LLAMA_SWAP_API_KEY`;
    ctx.ui.notify(note, "info");
  });
}