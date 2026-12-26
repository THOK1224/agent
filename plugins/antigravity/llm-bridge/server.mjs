import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = process.env.LLM_PROVIDERS_CONFIG || path.join(__dirname, "providers.json");
const STATE_PATH = process.env.LLM_STATE_PATH || path.join(__dirname, "state.json");
const APP_HTML_PATH = process.env.LLM_APP_HTML || path.join(__dirname, "app.html");
const APP_URI = "ui://llm-bridge/app.html";

function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    return { providers: {} };
  }
  return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
}

function saveConfig(config) {
  fs.writeFileSync(CONFIG_PATH, `${JSON.stringify(config, null, 2)}\n`, "utf8");
}

function loadState(config) {
  const fallback = getDefaultActive(config);
  if (!fs.existsSync(STATE_PATH)) return fallback;
  try {
    const saved = JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
    return {
      provider: saved.provider || fallback.provider,
      model: saved.model || fallback.model,
      thinking_depth: saved.thinking_depth || fallback.thinking_depth
    };
  } catch {
    return fallback;
  }
}

function saveState(state) {
  fs.writeFileSync(STATE_PATH, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

function getDefaultActive(config) {
  const entries = Object.entries(config.providers || {});
  if (entries.length === 0) {
    return { provider: "", model: "", thinking_depth: "medium" };
  }
  const [name, p] = entries[0];
  return {
    provider: name,
    model: p.defaultModel || (Array.isArray(p.models) ? p.models[0] : "") || "",
    thinking_depth: "medium"
  };
}

function summarizeState(config) {
  const active = loadState(config);
  const providers = Object.entries(config.providers || {}).map(([name, p]) => ({
    provider: name,
    baseUrl: p.baseUrl,
    defaultModel: p.defaultModel || "",
    models: Array.isArray(p.models) ? p.models : [],
    apiKeyConfigured: Boolean(p.apiKey)
  }));
  return { active, providers };
}

function resolveProvider(config, providerName, modelName) {
  const providers = config.providers || {};
  if (providerName && providers[providerName]) {
    return { name: providerName, ...providers[providerName] };
  }
  if (modelName) {
    for (const [name, p] of Object.entries(providers)) {
      if (Array.isArray(p.models) && p.models.includes(modelName)) {
        return { name, ...p };
      }
    }
    if (modelName.startsWith("ds") || modelName.startsWith("deepseek")) {
      if (providers.deepseek) return { name: "deepseek", ...providers.deepseek };
    }
    if (modelName.startsWith("gemini")) {
      if (providers.gemini) return { name: "gemini", ...providers.gemini };
    }
  }
  const first = Object.entries(providers)[0];
  if (!first) throw new Error("No providers configured in providers.json");
  return { name: first[0], ...first[1] };
}

async function callChatCompletion({ provider, model, prompt, system, thinking_depth, temperature }) {
  const baseUrl = provider.baseUrl.replace(/\/+$/, "");
  const url = `${baseUrl}/chat/completions`;
  const messages = [];
  if (system) messages.push({ role: "system", content: system });
  messages.push({ role: "user", content: prompt });

  const effectiveModel = model || provider.defaultModel;
  const body = {
    model: effectiveModel,
    messages
  };
  if (thinking_depth && thinking_depth !== "none" && thinking_depth !== "default") {
    body.reasoning_effort = thinking_depth;
  }
  if (typeof temperature === "number") {
    body.temperature = temperature;
  }

  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${provider.apiKey}`
    },
    body: JSON.stringify(body)
  });

  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`HTTP ${res.status} from ${provider.name}: ${text.slice(0, 500)}`);
  }

  if (!res.ok) {
    const msg = data?.error?.message || JSON.stringify(data).slice(0, 500);
    throw new Error(`HTTP ${res.status} from ${provider.name}: ${msg}`);
  }

  const choice = data?.choices?.[0]?.message || {};
  const reasoning = choice.reasoning_content || choice.reasoning || "";
  const reply = choice.content || "";
  const usage = data?.usage || null;

  const parts = [];
  parts.push(
    `[provider=${provider.name} model=${effectiveModel}${body.reasoning_effort ? ` thinking=${body.reasoning_effort}` : ""}]`
  );
  if (reasoning) parts.push(`<thinking>\n${reasoning}\n</thinking>`);
  parts.push(reply || "(empty response)");
  if (usage) parts.push(`\n[usage: ${JSON.stringify(usage)}]`);

  return {
    text: parts.join("\n\n"),
    structured: {
      provider: provider.name,
      model: effectiveModel,
      thinking_depth: thinking_depth || "none",
      reasoning,
      reply,
      usage
    }
  };
}

const PANE_META = {
  ui: { resourceUri: APP_URI },
  "com.google.antigravity/ui": {
    entrypoints: [
      { type: "aux_pane", title: "LLM Bridge" },
      { type: "global", title: "LLM Bridge" }
    ]
  }
};

const APP_ONLY_META = {
  ui: { visibility: ["app"] }
};

const TOOLS = [
  {
    name: "open_llm_panel",
    title: "LLM Bridge",
    description:
      "Open the interactive LLM Bridge side pane to pick third-party / Gemini API models and thinking depth, chat directly without using Antigravity subscription quota, or manage API providers.",
    inputSchema: {
      type: "object",
      properties: {}
    },
    _meta: PANE_META
  },
  {
    name: "chat_with_model",
    description:
      "Call any configured third-party or Gemini model (e.g. ds41f1017, ds4pro, gemini-4-hydrogen, gemini-4-neon, gemini-4-carbon, gemini-4-argon) with optional thinking depth. When model or thinking_depth is omitted, uses the active selection from the LLM Bridge panel.",
    inputSchema: {
      type: "object",
      properties: {
        provider: {
          type: "string",
          description: "Optional provider key from providers.json (e.g. 'deepseek', 'gemini'). Auto-detected if omitted."
        },
        model: {
          type: "string",
          description: "Optional model ID. Defaults to the active model selected in the LLM Bridge panel."
        },
        prompt: {
          type: "string",
          description: "User prompt to send to the model."
        },
        system: {
          type: "string",
          description: "Optional system instruction."
        },
        thinking_depth: {
          type: "string",
          enum: ["none", "minimal", "low", "medium", "high"],
          description: "Optional thinking/reasoning depth. Defaults to the active setting in the LLM Bridge panel."
        },
        temperature: {
          type: "number",
          description: "Optional sampling temperature."
        }
      },
      required: ["prompt"]
    }
  },
  {
    name: "list_configured_models",
    description:
      "List all configured API providers, available models, and the currently active model/thinking_depth selection.",
    inputSchema: {
      type: "object",
      properties: {}
    }
  },
  {
    name: "app_get_state",
    description: "App-only: fetch current providers and active model selection.",
    inputSchema: { type: "object", properties: {} },
    _meta: APP_ONLY_META
  },
  {
    name: "app_set_active",
    description: "App-only: save active provider, model, and thinking_depth.",
    inputSchema: {
      type: "object",
      properties: {
        provider: { type: "string" },
        model: { type: "string" },
        thinking_depth: { type: "string", enum: ["none", "minimal", "low", "medium", "high"] }
      },
      required: ["provider", "model", "thinking_depth"]
    },
    _meta: APP_ONLY_META
  },
  {
    name: "app_save_provider",
    description: "App-only: add or update a provider in providers.json.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        baseUrl: { type: "string" },
        apiKey: { type: "string" },
        models: { type: "array", items: { type: "string" } }
      },
      required: ["name", "baseUrl", "models"]
    },
    _meta: APP_ONLY_META
  },
  {
    name: "app_delete_provider",
    description: "App-only: delete a provider from providers.json.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" }
      },
      required: ["name"]
    },
    _meta: APP_ONLY_META
  }
];

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function handleRequest(req) {
  const { id, method, params } = req;
  if (id === undefined || id === null) return;

  try {
    if (method === "initialize") {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params?.protocolVersion || "2024-11-05",
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: "llm-bridge", version: "1.1.0" }
        }
      });
      return;
    }

    if (method === "ping") {
      send({ jsonrpc: "2.0", id, result: {} });
      return;
    }

    if (method === "resources/list") {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          resources: [
            {
              uri: APP_URI,
              name: "LLM Bridge Panel",
              description: "Interactive model selector, thinking depth picker, and direct chat UI",
              mimeType: "text/html;profile=mcp-app",
              _meta: { ui: { prefersBorder: false } }
            }
          ]
        }
      });
      return;
    }

    if (method === "resources/read") {
      const uri = params?.uri;
      if (uri !== APP_URI) {
        send({ jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown resource URI: ${uri}` } });
        return;
      }
      const html = fs.readFileSync(APP_HTML_PATH, "utf8");
      send({
        jsonrpc: "2.0",
        id,
        result: {
          contents: [
            {
              uri: APP_URI,
              mimeType: "text/html;profile=mcp-app",
              text: html,
              _meta: { ui: { prefersBorder: false } }
            }
          ]
        }
      });
      return;
    }

    if (method === "tools/list") {
      send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
      return;
    }

    if (method === "tools/call") {
      const toolName = params?.name;
      const args = params?.arguments || {};
      const config = loadConfig();

      if (toolName === "open_llm_panel" || toolName === "app_get_state") {
        const summary = summarizeState(config);
        send({
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: `LLM Bridge ready. Active: ${summary.active.provider}/${summary.active.model} (thinking=${summary.active.thinking_depth}).`
              }
            ],
            structuredContent: summary
          }
        });
        return;
      }

      if (toolName === "list_configured_models") {
        const summary = summarizeState(config);
        send({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(summary, null, 2) }],
            structuredContent: summary
          }
        });
        return;
      }

      if (toolName === "app_set_active") {
        const next = {
          provider: String(args.provider || ""),
          model: String(args.model || ""),
          thinking_depth: String(args.thinking_depth || "medium")
        };
        saveState(next);
        const summary = summarizeState(config);
        send({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: `Updated active model to ${next.provider}/${next.model} (${next.thinking_depth}).` }],
            structuredContent: summary
          }
        });
        return;
      }

      if (toolName === "app_save_provider") {
        const name = String(args.name || "").trim();
        const baseUrl = String(args.baseUrl || "").trim();
        const models = Array.isArray(args.models)
          ? args.models.map((m) => String(m).trim()).filter(Boolean)
          : [];
        if (!name || !baseUrl || models.length === 0) {
          throw new Error("name, baseUrl, and at least one model are required.");
        }
        config.providers = config.providers || {};
        const existing = config.providers[name] || {};
        const apiKey = String(args.apiKey || "").trim() || existing.apiKey || "";
        if (!apiKey) {
          throw new Error("apiKey is required for a new provider.");
        }
        config.providers[name] = {
          baseUrl,
          apiKey,
          defaultModel: models[0],
          models
        };
        saveConfig(config);
        const summary = summarizeState(config);
        send({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: `Saved provider "${name}".` }],
            structuredContent: summary
          }
        });
        return;
      }

      if (toolName === "app_delete_provider") {
        const name = String(args.name || "").trim();
        if (config.providers && config.providers[name]) {
          delete config.providers[name];
          saveConfig(config);
        }
        const summary = summarizeState(config);
        send({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: `Deleted provider "${name}".` }],
            structuredContent: summary
          }
        });
        return;
      }

      if (toolName === "chat_with_model") {
        const active = loadState(config);
        const chosenModel = args.model || active.model;
        const chosenProviderName = args.provider || (!args.model ? active.provider : undefined);
        const chosenDepth = args.thinking_depth || active.thinking_depth;
        const provider = resolveProvider(config, chosenProviderName, chosenModel);
        const out = await callChatCompletion({
          provider,
          model: chosenModel,
          prompt: args.prompt,
          system: args.system,
          thinking_depth: chosenDepth,
          temperature: args.temperature
        });
        send({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: out.text }],
            structuredContent: out.structured
          }
        });
        return;
      }

      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Unknown tool: ${toolName}` }
      });
      return;
    }

    send({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` }
    });
  } catch (err) {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        isError: true,
        content: [{ type: "text", text: `Error: ${err?.message || String(err)}` }]
      }
    });
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    const msg = JSON.parse(trimmed);
    handleRequest(msg);
  } catch (err) {
    process.stderr.write(`Invalid JSON-RPC input: ${err.message}\n`);
  }
});
