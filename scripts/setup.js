#!/usr/bin/env node

import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { installExtension } from "./install-extension.js";

const __filename = fileURLToPath(import.meta.url);

const MCP_SERVER_ENTRY = {
  command: "npx",
  args: ["-y", "github:thahaniazmi/SpiceMCP"],
};

/**
 * Return candidate MCP config locations for popular AI clients.
 */
function getClientConfigs() {
  const home = os.homedir();
  const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");

  const claudeConfig =
    process.platform === "win32"
      ? path.join(appData, "Claude", "claude_desktop_config.json")
      : process.platform === "darwin"
        ? path.join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json")
        : path.join(home, ".config", "Claude", "claude_desktop_config.json");

  return [
    { name: "Antigravity", path: path.join(home, ".gemini", "antigravity", "mcp_config.json") },
    { name: "Claude Desktop", path: claudeConfig },
    { name: "Claude Code", path: path.join(home, ".claude.json"), requireFile: true },
    { name: "Cursor", path: path.join(home, ".cursor", "mcp.json") },
    { name: "Gemini CLI", path: path.join(home, ".gemini", "settings.json") },
    { name: "Windsurf", path: path.join(home, ".codeium", "windsurf", "mcp_config.json") },
  ];
}

/**
 * Safely merge `mcpServers.spotify` into an existing client config file if its parent folder exists.
 */
function configureClient(client) {
  const dir = path.dirname(client.path);
  if (!fs.existsSync(dir) || (client.requireFile && !fs.existsSync(client.path))) {
    return { configured: false, reason: "not-installed" };
  }

  let data = {};
  if (fs.existsSync(client.path)) {
    const raw = fs.readFileSync(client.path, "utf8").trim();
    if (raw) {
      try {
        data = JSON.parse(raw);
      } catch (err) {
        return {
          configured: false,
          reason: `invalid-json (${err.message})`,
        };
      }
    }
  }

  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return { configured: false, reason: "unexpected-json-root" };
  }

  data.mcpServers = {
    ...(data.mcpServers && typeof data.mcpServers === "object" && !Array.isArray(data.mcpServers)
      ? data.mcpServers
      : {}),
    spotify: MCP_SERVER_ENTRY,
  };

  fs.writeFileSync(client.path, JSON.stringify(data, null, 2) + "\n", "utf8");
  return { configured: true, path: client.path };
}

export function runSetup() {
  console.log("=== Step 1/2: Installing Spicetify Extension ===\n");
  installExtension();

  console.log("\n=== Step 2/2: Configuring AI Clients ===\n");
  const configured = [];

  for (const client of getClientConfigs()) {
    const result = configureClient(client);
    if (result.configured) {
      configured.push(client.name);
      console.log(`Configured ${client.name} -> ${result.path}`);
    } else if (result.reason !== "not-installed") {
      console.warn(`Skipped ${client.name}: ${result.reason} (${client.path})`);
    }
  }

  if (configured.length === 0) {
    console.log(
      "No supported AI client config folders were detected automatically.\n" +
        "Add this snippet to your MCP client config manually:\n\n" +
        JSON.stringify({ mcpServers: { spotify: MCP_SERVER_ENTRY } }, null, 2)
    );
  } else {
    console.log(
      `\nAll set! Restart ${configured.join(", ")} (with Spotify Desktop open) and start asking your AI to control Spotify.`
    );
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  runSetup();
}
