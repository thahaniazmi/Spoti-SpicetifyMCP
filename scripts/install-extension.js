#!/usr/bin/env node

import fs from "fs";
import os from "os";
import path from "path";
import { execSync, spawnSync } from "child_process";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const EXTENSION_NAME = "mcp-bridge.js";
const SOURCE_PATH = path.resolve(__dirname, "..", "extension", EXTENSION_NAME);

/**
 * Determine the Spicetify Extensions directory across Windows, macOS, and Linux.
 * Checks `spicetify -c` first to respect custom config paths, then falls back to OS defaults.
 */
export function getSpicetifyExtensionsDir() {
  try {
    const configPath = execSync("spicetify -c", {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();

    if (configPath) {
      return path.join(path.dirname(configPath), "Extensions");
    }
  } catch {
    // Fall back to standard OS locations below.
  }

  if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    return path.join(appData, "spicetify", "Extensions");
  }

  const configBase = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(configBase, "spicetify", "Extensions");
}

function runSpicetify(args) {
  const result = spawnSync("spicetify", args, {
    stdio: "inherit",
    shell: process.platform === "win32",
  });

  if (result.error) {
    if (result.error.code === "ENOENT") {
      console.error(
        "\nError: `spicetify` was not found in your PATH.\n" +
          "Install Spicetify first: https://spicetify.app/docs/getting-started\n" +
          `Once installed, run:\n  spicetify config extensions ${EXTENSION_NAME}\n  spicetify apply`
      );
      process.exit(1);
    }
    throw result.error;
  }

  if (result.status !== 0) {
    console.error(
      `\nError: \`spicetify ${args.join(" ")}\` exited with code ${result.status}.\n` +
        "Make sure Spicetify is installed and in your PATH: https://spicetify.app/docs/getting-started"
    );
    process.exit(result.status ?? 1);
  }
}

export function installExtension() {
  if (!fs.existsSync(SOURCE_PATH)) {
    console.error(`Error: Extension source file not found at ${SOURCE_PATH}`);
    process.exit(1);
  }

  const extensionsDir = getSpicetifyExtensionsDir();
  const targetPath = path.join(extensionsDir, EXTENSION_NAME);

  fs.mkdirSync(extensionsDir, { recursive: true });
  fs.copyFileSync(SOURCE_PATH, targetPath);
  console.log(`Copied ${EXTENSION_NAME} -> ${targetPath}`);

  console.log(`\nEnabling extension in Spicetify...`);
  runSpicetify(["config", "extensions", EXTENSION_NAME]);

  console.log(`\nApplying Spicetify configuration...`);
  runSpicetify(["apply"]);

  console.log(
    `\nDone! ${EXTENSION_NAME} is installed and active.\n` +
      "Keep Spotify Desktop open and add this server to your MCP client config."
  );
}

// Run automatically when executed directly via `node scripts/install-extension.js`
if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  installExtension();
}
