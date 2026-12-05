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

interface SwapModel {
  id: string;
  object?: string;
  created?: number;
  owned_by?: string;
  architecture?: SwapModelArchitecture;
  supported_parameters?: string[];
  context_length?: number;
  context_window?: number;
  meta?: {
    llamaswap?: {
      modelID?: string;
      type?: string;
      aliases?: string[];
      upstream?: string;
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

/**
 * Reasoning-effort mapping is a passthrough: every pi thinking level maps to the same
 * string sent to the server. "off" maps to "none" because some OpenAI-compatible servers
 * reject an explicit "off" value. llama-swap doesn't expose per-model reasoning support
 * yet, so all levels are offered unconditionally.
 */
const THINKING_LEVEL_PASSTHROUGH = {
  off: "none",
  minimal: "minimal",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
} as const;

/** Map one llama-swap entry to a pi-ai chat model config. */
function toModelConfig(model: SwapModel, serverUrl: string, providerId: string): Record<string, unknown> {
  const input = model.architecture?.input_modalities?.includes("image") ? ["text", "image"] : ["text"];
  const contextWindow = contextWindowOf(model);
  const loaded = model.status?.value === "loaded";
  const loadedNote = loaded ? " (loaded)" : "";

  return {
    id: model.id,
    name: `${model.id} (llama-swap)${loadedNote}`,
    provider: providerId,
    api: "openai-completions",
    baseUrl: `${serverUrl}/v1`,
    reasoning: true,
    thinkingLevelMap: { ...THINKING_LEVEL_PASSTHROUGH },
    input,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens: contextWindow,
    compat: {
      supportsStore: false,
      supportsReasoningEffort: true,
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