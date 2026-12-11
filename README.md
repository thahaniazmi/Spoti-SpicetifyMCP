<div align="center">
  <img src="./assets/logo.svg" alt="SpiceMCP Logo" width="136" height="136" />

  <h1>SpiceMCP</h1>

  <p>
    <strong>Control Spotify Desktop from Claude, Cursor, Gemini CLI, and any MCP client.</strong><br />
    Powered by <a href="https://spicetify.app">Spicetify</a> — no Spotify Developer account, OAuth, or API keys required.
  </p>

  <p>
    <img src="https://img.shields.io/badge/Node.js-18%2B-1DB954?style=for-the-badge&logo=node.js&logoColor=white" alt="Node.js 18+" />
    <img src="https://img.shields.io/badge/MCP%20Tools-23-121212?style=for-the-badge" alt="23 MCP Tools" />
    <img src="https://img.shields.io/badge/API%20Keys-None-1ED760?style=for-the-badge" alt="No API Keys" />
    <img src="https://img.shields.io/badge/License-MIT-blue?style=for-the-badge" alt="MIT License" />
  </p>
</div>

---

## Quick Start

**Prerequisites:** Node.js 18+, Spotify Desktop, and [Spicetify](https://spicetify.app/docs/getting-started).

```bash
npx -y github:thahaniazmi/Spoti-SpicetifyMCP --setup
```

Installs `mcp-bridge.js` into Spicetify, runs `spicetify apply`, and lets you choose which AI client(s) to configure (**Antigravity**, **Claude Desktop**, **Claude Code**, **Cursor**, **Gemini CLI**, **OpenCode**, **OpenAI Codex CLI**, **Zed**, **Windsurf**, **VS Code**, **Cline**, **Roo Code**, **LM Studio**, or **Goose**). Refresh/restart your AI client with Spotify open.

<details>
<summary>Manual setup / GitHub Release / From source</summary>

**Manual MCP config:**
- **Antigravity:** `~/.gemini/antigravity/mcp_config.json`
- **Claude Desktop:** `%APPDATA%\Claude\claude_desktop_config.json` (Windows) or `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS)
- **Claude Code:** `~/.claude.json`
- **Cursor:** `~/.cursor/mcp.json`
- **Gemini CLI:** `~/.gemini/settings.json`
- **OpenCode:** `~/.config/opencode/opencode.json` *(uses `"mcp"` with `"type": "local"` and `"command": ["npx", "-y", "github:thahaniazmi/Spoti-SpicetifyMCP"]`)*
- **OpenAI Codex CLI:** `~/.codex/config.toml` *(uses `[mcp_servers.spotify]`)*
- **Zed:** `~/.config/zed/settings.json` / `%APPDATA%\Zed\settings.json` *(uses `"context_servers"`)*
- **Windsurf:** `~/.codeium/windsurf/mcp_config.json`
- **VS Code:** `%APPDATA%\Code\User\mcp.json` (Windows) or `~/Library/Application Support/Code/User/mcp.json` (macOS) *(uses `"servers"` instead of `"mcpServers"`)*
- **Cline / Roo Code:** VS Code `globalStorage` MCP settings file
- **LM Studio:** `~/.lmstudio/mcp.json`
- **Goose:** `~/.config/goose/config.yaml` / `%APPDATA%\Block\goose\config\config.yaml`
```json
{
  "mcpServers": {
    "spotify": {
      "command": "npx",
      "args": ["-y", "github:thahaniazmi/Spoti-SpicetifyMCP"]
    }
  }
}
```

**Manual extension install:** Download `mcp-bridge.js` from the [Latest Release](https://github.com/thahaniazmi/Spoti-SpicetifyMCP/releases/latest), place it in `%APPDATA%\spicetify\Extensions\` (Windows) or `~/.config/spicetify/Extensions/` (macOS/Linux), and run:
```bash
spicetify config extensions mcp-bridge.js && spicetify apply
```

**From source:**
```bash
git clone https://github.com/thahaniazmi/Spoti-SpicetifyMCP.git
cd SpiceMCP && npm install && npm run install-extension
```
</details>

## Architecture

```text
AI Client ──(stdio / MCP)──▶ src/index.js ──(ws://127.0.0.1:8974)──▶ extension/mcp-bridge.js ──▶ Spotify Desktop
```

## Tools (23)

| Category | Tools |
| --- | --- |
| **Playback & Queue** | `get_now_playing`, `play_uri`, `control_playback`, `add_to_queue`, `get_queue`, `set_volume`, `set_playback_modes`, `seek_to` |
| **Playlists & Folders** | `get_user_playlists`, `get_playlist_folders`, `get_playlist_tracks`, `create_playlist`, `add_tracks_to_playlist`, `remove_tracks_from_playlist`, `move_playlists`, `create_folder`, `delete_folder` |
| **Search & Library** | `search_tracks`, `get_liked_songs`, `toggle_like_track`, `get_top_items`, `get_recently_played` |
| **Safety & Undo** | `undo_last_action` *(reverts playlist edits, created playlists, likes, playback, queue, volume, modes, and seek)* |

## Example Prompts

> *"Look at my top artists from the last 4 weeks, make a 15-song late-night synthwave playlist, and play it on shuffle."*
>
> *"Like the current song, queue 3 similar tracks, and set volume to 65%."*

## Troubleshooting

- **Not connected:** Keep Spotify Desktop open and re-run `npx -y github:thahaniazmi/Spoti-SpicetifyMCP --install-extension`.
- **Multiple AI clients at once:** SpiceMCP automatically shares port `8974` via local relay, so you can run Antigravity, OpenCode, Cursor, and Claude simultaneously. Set `SPICETIFY_MCP_PORT` if you need a custom port.
- **After a Spotify update:** Run `spicetify update && spicetify apply`.

## Credits & License

Built with [Gemini](https://gemini.google.com), [Spicetify](https://spicetify.app), and the [Model Context Protocol](https://modelcontextprotocol.io). Licensed under [MIT](LICENSE).
