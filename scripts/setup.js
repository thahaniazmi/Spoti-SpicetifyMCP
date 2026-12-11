#!/usr/bin/env node

import fs from "fs";
import os from "os";
import path from "path";
import { createInterface } from "readline/promises";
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
    { id: "antigravity", name: "Antigravity", path: path.join(home, ".gemini", "antigravity", "mcp_config.json") },
    { id: "claude", name: "Claude Desktop", path: claudeConfig },
    { id: "claude-code", name: "Claude Code", path: path.join(home, ".claude.json"), requireFile: true },
    { id: "cursor", name: "Cursor", path: path.join(home, ".cursor", "mcp.json") },
    { id: "gemini", name: "Gemini CLI", path: path.join(home, ".gemini", "settings.json") },
    { id: "windsurf", name: "Windsurf", path: path.join(home, ".codeium", "windsurf", "mcp_config.json") },
  ];
}

function isClientInstalled(client) {
  const dir = path.dirname(client.path);
  return fs.existsSync(dir) && (!client.requireFile || fs.existsSync(client.path));
}

/**
 * Safely merge `mcpServers.spotify` into a client config file.
 */
function configureClient(client) {
  const dir = path.dirname(client.path);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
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

/**
 * Prompt the user to choose which AI client(s) to configure.
 */
async function promptClientSelection(detectedClients) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log("Detected AI clients:");
    detectedClients.forEach((client, index) => {
      console.log(`  ${index + 1}) ${client.name} (${client.path})`);
    });
    console.log("  a) All detected clients");
    console.log("  0) Skip (configure manually later)\n");

    const answer = (
      await rl.question("Which client(s) would you like to configure? (e.g. 1, 1,2, a, or 0) [1]: ")
    )
      .trim()
      .toLowerCase();

    if (!answer) {
      return [detectedClients[0]];
    }
    if (answer === "0" || answer === "n" || answer === "no" || answer === "skip") {
      return [];
    }
    if (answer === "a" || answer === "all") {
      return detectedClients;
    }

    const picked = [];
    const seen = new Set();
    for (const token of answer.split(/[\s,]+/).filter(Boolean)) {
      const idx = Number(token) - 1;
      if (Number.isInteger(idx) && idx >= 0 && idx < detectedClients.length && !seen.has(idx)) {
        seen.add(idx);
        picked.push(detectedClients[idx]);
      } else {
        const byId = detectedClients.find(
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

  if (detectedClients.length === 0) {
    console.log(
      "No supported AI client config folders were detected automatically.\n" +
        "Add this snippet to your MCP client config manually:\n\n" +
        JSON.stringify({ mcpServers: { spotify: MCP_SERVER_ENTRY } }, null, 2)
    );
    return;
  }

  let selectedClients = [];
  const clientFlag = cliArgs.find((a) => a.startsWith("--client="));

  if (cliArgs.includes("--all")) {
    selectedClients = detectedClients;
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
    selectedClients = await promptClientSelection(detectedClients);
  } else {
    // Non-interactive fallback: configure only the first detected client to avoid port 8974 conflicts.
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
