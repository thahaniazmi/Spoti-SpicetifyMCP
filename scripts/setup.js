#!/usr/bin/env node

import fs from "fs";
import os from "os";
import path from "path";
import { createInterface } from "readline/promises";
import { fileURLToPath } from "url";
import { installExtension } from "./install-extension.js";

const __filename = fileURLToPath(import.meta.url);

const REPO_SPEC = "github:thahaniazmi/Spoti-SpicetifyMCP";

const MCP_SERVER_ENTRY = {
  command: "npx",
  args: ["-y", REPO_SPEC],
};

const VSCODE_SERVER_ENTRY = {
  type: "stdio",
  ...MCP_SERVER_ENTRY,
};

const OPENCODE_SERVER_ENTRY = {
  type: "local",
  command: [MCP_SERVER_ENTRY.command, ...MCP_SERVER_ENTRY.args],
  enabled: true,
};

const ZED_SERVER_ENTRY = {
  command: {
    path: MCP_SERVER_ENTRY.command,
    args: MCP_SERVER_ENTRY.args,
  },
};

/**
 * Strip // and /* * / comments from JSONC strings without touching strings containing URLs.
 */
function stripJsonComments(input) {
  return input.replace(/\\"|"(?:\\"|[^"])*"|(\/\/.*|\/\*[\s\S]*?\*\/)/g, (m, g) => (g ? "" : m));
}

/**
 * Return MCP config locations for all major AI clients across Windows, macOS, and Linux.
 */
function getClientConfigs() {
  const home = os.homedir();
  const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
  const configDir =
    process.platform === "win32"
      ? appData
      : process.platform === "darwin"
        ? path.join(home, "Library", "Application Support")
        : process.env.XDG_CONFIG_HOME || path.join(home, ".config");

  const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(home, ".config");
  const vscodeUserDir = path.join(configDir, "Code", "User");
  const zedConfigPath =
    process.platform === "win32"
      ? path.join(appData, "Zed", "settings.json")
      : path.join(xdgConfig, "zed", "settings.json");
  const gooseConfigPath =
    process.platform === "win32"
      ? path.join(appData, "Block", "goose", "config", "config.yaml")
      : path.join(xdgConfig, "goose", "config.yaml");

  return [
    {
      id: "antigravity",
      name: "Antigravity",
      format: "json",
      path: path.join(home, ".gemini", "antigravity", "mcp_config.json"),
      rootKey: "mcpServers",
      entry: MCP_SERVER_ENTRY,
    },
    {
      id: "claude",
      name: "Claude Desktop",
      format: "json",
      path: path.join(configDir, "Claude", "claude_desktop_config.json"),
      rootKey: "mcpServers",
      entry: MCP_SERVER_ENTRY,
    },
    {
      id: "claude-code",
      name: "Claude Code",
      format: "json",
      path: path.join(home, ".claude.json"),
      rootKey: "mcpServers",
      entry: MCP_SERVER_ENTRY,
      requireFile: true,
    },
    {
      id: "cursor",
      name: "Cursor",
      format: "json",
      path: path.join(home, ".cursor", "mcp.json"),
      rootKey: "mcpServers",
      entry: MCP_SERVER_ENTRY,
    },
    {
      id: "gemini",
      name: "Gemini CLI",
      format: "json",
      path: path.join(home, ".gemini", "settings.json"),
      rootKey: "mcpServers",
      entry: MCP_SERVER_ENTRY,
    },
    {
      id: "opencode",
      name: "OpenCode",
      format: "json",
      allowComments: true,
      path: path.join(xdgConfig, "opencode", "opencode.json"),
      rootKey: "mcp",
      entry: OPENCODE_SERVER_ENTRY,
    },
    {
      id: "codex",
      name: "OpenAI Codex CLI",
      format: "toml-codex",
      path: path.join(home, ".codex", "config.toml"),
    },
    {
      id: "zed",
      name: "Zed",
      format: "json",
      allowComments: true,
      path: zedConfigPath,
      rootKey: "context_servers",
      entry: ZED_SERVER_ENTRY,
    },
    {
      id: "windsurf",
      name: "Windsurf",
      format: "json",
      path: path.join(home, ".codeium", "windsurf", "mcp_config.json"),
      rootKey: "mcpServers",
      entry: MCP_SERVER_ENTRY,
    },
    {
      id: "vscode",
      name: "VS Code",
      format: "json",
      path: path.join(vscodeUserDir, "mcp.json"),
      rootKey: "servers",
      entry: VSCODE_SERVER_ENTRY,
    },
    {
      id: "cline",
      name: "Cline (VS Code)",
      format: "json",
      path: path.join(vscodeUserDir, "globalStorage", "saoudrizwan.claude-dev", "settings", "cline_mcp_settings.json"),
      rootKey: "mcpServers",
      entry: MCP_SERVER_ENTRY,
    },
    {
      id: "roo",
      name: "Roo Code (VS Code)",
      format: "json",
      path: path.join(vscodeUserDir, "globalStorage", "rooveterinaryinc.roo-cline", "settings", "mcp_settings.json"),
      rootKey: "mcpServers",
      entry: MCP_SERVER_ENTRY,
    },
    {
      id: "lmstudio",
      name: "LM Studio",
      format: "json",
      path: path.join(home, ".lmstudio", "mcp.json"),
      rootKey: "mcpServers",
      entry: MCP_SERVER_ENTRY,
    },
    {
      id: "goose",
      name: "Goose",
      format: "yaml-goose",
      path: gooseConfigPath,
    },
  ];
}

function isClientInstalled(client) {
  const dir = path.dirname(client.path);
  return fs.existsSync(dir) && (!client.requireFile || fs.existsSync(client.path));
}

function configureJsonClient(client) {
  let data = {};
  if (fs.existsSync(client.path)) {
    const raw = fs.readFileSync(client.path, "utf8").trim();
    if (raw) {
      try {
        const cleaned = client.allowComments ? stripJsonComments(raw) : raw;
        data = JSON.parse(cleaned);
      } catch (err) {
        return { configured: false, reason: `invalid-json (${err.message})` };
      }
    }
  }

  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return { configured: false, reason: "unexpected-json-root" };
  }

  const key = client.rootKey || "mcpServers";
  const existing =
    data[key] && typeof data[key] === "object" && !Array.isArray(data[key]) ? data[key] : {};

  data[key] = {
    ...existing,
    spotify: client.entry || MCP_SERVER_ENTRY,
  };

  fs.writeFileSync(client.path, JSON.stringify(data, null, 2) + "\n", "utf8");
  return { configured: true, path: client.path };
}

function configureCodexToml(client) {
  const block = `[mcp_servers.spotify]\ncommand = "npx"\nargs = ["-y", "${REPO_SPEC}"]\n`;
  let content = fs.existsSync(client.path) ? fs.readFileSync(client.path, "utf8") : "";

  const sectionRe = /^\[mcp_servers\.spotify\]\r?\n[\s\S]*?(?=^\[|\Z)/m;
  if (sectionRe.test(content)) {
    content = content.replace(sectionRe, block);
  } else {
    content = content.trimEnd() ? `${content.trimEnd()}\n\n${block}` : block;
  }

  fs.writeFileSync(client.path, content, "utf8");
  return { configured: true, path: client.path };
}

function configureGooseYaml(client) {
  const spotifyBlock =
    `  spotify:\n` +
    `    name: "Spotify (SpiceMCP)"\n` +
    `    type: "stdio"\n` +
    `    enabled: true\n` +
    `    cmd: "npx"\n` +
    `    args:\n` +
    `      - "-y"\n` +
    `      - "${REPO_SPEC}"\n`;

  let content = fs.existsSync(client.path) ? fs.readFileSync(client.path, "utf8") : "";

  if (/^extensions:\s*$/m.test(content)) {
    const existingSpotifyRe = /^  spotify:\r?\n(?:    .*\r?\n)*/m;
    if (existingSpotifyRe.test(content)) {
      content = content.replace(existingSpotifyRe, spotifyBlock);
    } else {
      content = content.replace(/^extensions:\s*\r?\n/m, `extensions:\n${spotifyBlock}`);
    }
  } else {
    content = content.trimEnd()
      ? `${content.trimEnd()}\n\nextensions:\n${spotifyBlock}`
      : `extensions:\n${spotifyBlock}`;
  }

  fs.writeFileSync(client.path, content, "utf8");
  return { configured: true, path: client.path };
}

/**
 * Safely merge `spotify` into a client's MCP config file.
 */
function configureClient(client) {
  const dir = path.dirname(client.path);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  if (client.format === "toml-codex") return configureCodexToml(client);
  if (client.format === "yaml-goose") return configureGooseYaml(client);
  return configureJsonClient(client);
}

/**
 * Prompt the user to choose which AI client(s) to configure from all supported clients.
 */
async function promptClientSelection(allClients, detectedSet) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log("Supported AI clients:");
    allClients.forEach((client, index) => {
      const badge = detectedSet.has(client.id) ? " [detected]" : "";
      console.log(`  ${index + 1}) ${client.name}${badge}`);
    });
    console.log("  a) All detected clients");
    console.log("  0) Skip (configure manually later)\n");

    const defaultIndex = allClients.findIndex((c) => detectedSet.has(c.id));
    const defaultChoice = defaultIndex >= 0 ? String(defaultIndex + 1) : "1";

    const answer = (
      await rl.question(
        `Which client(s) would you like to configure? (e.g. 1, 1,2, a, or 0) [${defaultChoice}]: `
      )
    )
      .trim()
      .toLowerCase();

    const effective = answer || defaultChoice;

    if (effective === "0" || effective === "n" || effective === "no" || effective === "skip") {
      return [];
    }
    if (effective === "a" || effective === "all") {
      const detected = allClients.filter((c) => detectedSet.has(c.id));
      return detected.length > 0 ? detected : allClients;
    }

    const picked = [];
    const seen = new Set();
    for (const token of effective.split(/[\s,]+/).filter(Boolean)) {
      const idx = Number(token) - 1;
      if (Number.isInteger(idx) && idx >= 0 && idx < allClients.length && !seen.has(idx)) {
        seen.add(idx);
        picked.push(allClients[idx]);
      } else {
        const byId = allClients.find(
          (c) => c.id === token || c.name.toLowerCase() === token
        );
        if (byId && !picked.includes(byId)) {
          picked.push(byId);
        }
      }
    }

    if (picked.length === 0) {
      console.log("No valid selection entered — skipping automatic client configuration.");
    }
    return picked;
  } finally {
    rl.close();
  }
}

export async function runSetup(cliArgs = []) {
  console.log("=== Step 1/2: Installing Spicetify Extension ===\n");
  installExtension();

  console.log("\n=== Step 2/2: Configure Your AI Client ===\n");
  const allClients = getClientConfigs();
  const detectedClients = allClients.filter(isClientInstalled);
  const detectedSet = new Set(detectedClients.map((c) => c.id));

  let selectedClients = [];
  const clientFlag = cliArgs.find((a) => a.startsWith("--client="));

  if (cliArgs.includes("--all")) {
    selectedClients = detectedClients.length > 0 ? detectedClients : allClients;
  } else if (clientFlag) {
    const requested = clientFlag
      .slice("--client=".length)
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    selectedClients = allClients.filter(
      (c) => requested.includes(c.id) || requested.includes(c.name.toLowerCase())
    );
    if (selectedClients.length === 0) {
      console.warn(
        `No matching client found for ${clientFlag}. Available: ${allClients.map((c) => c.id).join(", ")}`
      );
      return;
    }
  } else if (process.stdin.isTTY) {
    selectedClients = await promptClientSelection(allClients, detectedSet);
  } else if (detectedClients.length > 0) {
    selectedClients = [detectedClients[0]];
  }

  if (selectedClients.length === 0) {
    console.log(
      "\nSkipped automatic client config. You can add this snippet manually anytime:\n\n" +
        JSON.stringify({ mcpServers: { spotify: MCP_SERVER_ENTRY } }, null, 2)
    );
    return;
  }

  const configured = [];
  for (const client of selectedClients) {
    const result = configureClient(client);
    if (result.configured) {
      configured.push(client.name);
      console.log(`Configured ${client.name} -> ${result.path}`);
    } else {
      console.warn(`Skipped ${client.name}: ${result.reason} (${client.path})`);
    }
  }

  if (configured.length > 0) {
    console.log(
      `\nAll set! Refresh/restart ${configured.join(", ")} (with Spotify Desktop open) and start asking your AI to control Spotify.`
    );
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  await runSetup(process.argv.slice(2));
}
