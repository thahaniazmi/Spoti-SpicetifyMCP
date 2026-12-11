#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { WebSocket, WebSocketServer } from "ws";
import { z } from "zod";
import crypto from "crypto";
import { installExtension } from "../scripts/install-extension.js";
import { runSetup } from "../scripts/setup.js";

// Handle CLI flags before starting the stdio MCP server or binding the WebSocket port.
const args = process.argv.slice(2);
if (args.includes("--setup")) {
  await runSetup(args);
  process.exit(0);
}
if (args.includes("--install-extension")) {
  installExtension();
  process.exit(0);
}
if (args.includes("--help") || args.includes("-h")) {
  console.log(
    "spotify-spicetify-mcp\n\n" +
      "Usage:\n" +
      "  spotify-spicetify-mcp                              Start the local MCP server (stdio)\n" +
      "  spotify-spicetify-mcp --setup                      Install extension & interactively pick AI client(s)\n" +
      "  spotify-spicetify-mcp --setup --client=antigravity Install extension & configure specific client(s)\n" +
      "  spotify-spicetify-mcp --setup --all                Install extension & configure all detected clients\n" +
      "  spotify-spicetify-mcp --install-extension          Install only mcp-bridge.js into Spicetify and apply\n" +
      "  spotify-spicetify-mcp --help                       Show this help message\n"
  );
  process.exit(0);
}

const HOST = "127.0.0.1";
const parsedPort = Number(process.env.SPICETIFY_MCP_PORT);
const PORT = Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : 8974;
const parsedTimeout = Number(process.env.SPICETIFY_MCP_TIMEOUT_MS);
const REQUEST_TIMEOUT_MS = Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : 10000;

const SPOTIFY_TRACK_URI_RE = /^spotify:track:[a-zA-Z0-9]+$/;
const SPOTIFY_PLAYLIST_URI_RE = /^spotify:playlist:[a-zA-Z0-9]+$/;
const SPOTIFY_FOLDER_URI_RE = /^spotify:(?:user:[^:]+:)?folder:[a-zA-Z0-9]+$/;
const SPOTIFY_PLAYABLE_URI_RE =
  /^spotify:(track|album|playlist|artist|episode|show):[a-zA-Z0-9]+$/;

let wss = null;
let spotifySocket = null;
let relayClient = null;
let bridgeError = null;
const pendingRequests = new Map();

/**
 * Reject all in-flight bridge requests (e.g., if Spotify closes or restarts mid-call).
 */
function rejectAllPending(reason) {
  for (const [id, handler] of pendingRequests.entries()) {
    pendingRequests.delete(id);
    handler.reject(new Error(reason));
  }
}

// ---------------------------------------------------------------------------
// 1. Local WebSocket Bridge + Multi-Client Auto-Relay on 127.0.0.1:8974
// ---------------------------------------------------------------------------
function startPrimaryBridge() {
  const serverSocket = new WebSocketServer({ host: HOST, port: PORT });

  serverSocket.on("listening", () => {
    wss = serverSocket;
    bridgeError = null;
    console.error(`[spicetify-mcp] WebSocket bridge listening on ws://${HOST}:${PORT}`);
  });

  serverSocket.on("error", (err) => {
    if (err.code === "EADDRINUSE") {
      // Another SpiceMCP instance already holds the port — connect to it as a relay client
      // so multiple AI clients (Antigravity, OpenCode, Cursor, Claude, etc.) work simultaneously.
      console.error(`[spicetify-mcp] Port ${PORT} is held by another SpiceMCP instance; connecting as relay client.`);
      try {
        serverSocket.close();
      } catch {
        // Ignore close errors.
      }
      connectAsRelay();
    } else {
      bridgeError = `WebSocket bridge failed to start: ${err.message}`;
      console.error(`[spicetify-mcp] ${bridgeError}`);
    }
  });

  serverSocket.on("connection", (ws) => {
    let role = "unknown";

    // Backwards-compatible fallback for older mcp-bridge.js that doesn't send spotify_hello.
    const spotifyFallbackTimer = setTimeout(() => {
      if (role === "unknown") {
        promoteToSpotifySocket(ws);
      }
    }, 150);

    function promoteToSpotifySocket(sock) {
      role = "spotify";
      if (spotifySocket && spotifySocket !== sock) {
        try {
          spotifySocket.terminate();
        } catch {
          // Ignore termination errors on stale sockets.
        }
      }
      spotifySocket = sock;
      console.error("[spicetify-mcp] Spotify desktop client connected.");
    }

    ws.on("message", async (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        console.error("[spicetify-mcp] Ignored malformed message on WebSocket bridge.");
        return;
      }

      if (msg.type === "relay_hello") {
        clearTimeout(spotifyFallbackTimer);
        role = "relay";
        if (spotifySocket === ws) spotifySocket = null;
        return;
      }

      if (msg.type === "spotify_hello") {
        clearTimeout(spotifyFallbackTimer);
        promoteToSpotifySocket(ws);
        return;
      }

      if (msg.type === "relay_request" && role === "relay") {
        try {
          const result = await callSpotify(msg.action, msg.payload || {});
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "relay_response", id: msg.id, ok: true, result }));
          }
        } catch (err) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(
              JSON.stringify({
                type: "relay_response",
                id: msg.id,
                ok: false,
                error: err?.message || String(err),
              })
            );
          }
        }
        return;
      }

      // Otherwise treat as response from Spotify Desktop extension.
      if (role === "unknown") {
        clearTimeout(spotifyFallbackTimer);
        promoteToSpotifySocket(ws);
      }

      const handler = pendingRequests.get(msg.id);
      if (!handler) return;
      pendingRequests.delete(msg.id);

      if (msg.ok) {
        handler.resolve(msg.result);
      } else {
        handler.reject(new Error(msg.error || "Unknown error returned by Spotify client."));
      }
    });

    ws.on("close", () => {
      clearTimeout(spotifyFallbackTimer);
      if (spotifySocket === ws) {
        spotifySocket = null;
        console.error("[spicetify-mcp] Spotify desktop client disconnected.");
        rejectAllPending(
          "Spotify desktop client disconnected before completing the request. Please ensure Spotify is still open."
        );
      }
    });

    ws.on("error", (err) => {
      console.error("[spicetify-mcp] WebSocket client error:", err.message);
    });
  });
}

function connectAsRelay() {
  if (relayClient && (relayClient.readyState === WebSocket.OPEN || relayClient.readyState === WebSocket.CONNECTING)) {
    return;
  }

  const ws = new WebSocket(`ws://${HOST}:${PORT}`);
  relayClient = ws;

  ws.on("open", () => {
    bridgeError = null;
    ws.send(JSON.stringify({ type: "relay_hello" }));
    console.error(`[spicetify-mcp] Connected to active SpiceMCP bridge on ws://${HOST}:${PORT}`);
  });

  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (msg.type !== "relay_response") return;

    const handler = pendingRequests.get(msg.id);
    if (!handler) return;
    pendingRequests.delete(msg.id);

    if (msg.ok) {
      handler.resolve(msg.result);
    } else {
      handler.reject(new Error(msg.error || "Unknown error returned by SpiceMCP relay."));
    }
  });

  ws.on("close", () => {
    if (relayClient === ws) {
      relayClient = null;
      rejectAllPending("Primary SpiceMCP bridge closed. Reconnecting...");
      // Attempt to take over primary port or reconnect as relay if another instance won.
      setTimeout(() => {
        if (!wss) startPrimaryBridge();
      }, 300);
    }
  });

  ws.on("error", (err) => {
    console.error("[spicetify-mcp] Relay connection error:", err.message);
  });
}

startPrimaryBridge();

/**
 * Send a command to Spotify Desktop (directly or via the active SpiceMCP relay) and await its response.
 */
function callSpotify(action, payload = {}) {
  if (bridgeError) {
    return Promise.reject(new Error(bridgeError));
  }

  const isRelay = relayClient && relayClient.readyState === WebSocket.OPEN;
  const targetSocket = isRelay ? relayClient : spotifySocket;

  if (!targetSocket || targetSocket.readyState !== WebSocket.OPEN) {
    return Promise.reject(
      new Error(
        `Spotify desktop client is not connected to ws://${HOST}:${PORT}. ` +
          "Make sure: (1) Spotify Desktop is open, and (2) the Spicetify extension is installed (run `npx -y github:thahaniazmi/Spoti-SpicetifyMCP --setup`)."
      )
    );
  }

  const id = crypto.randomUUID();
  const outbound = isRelay
    ? { type: "relay_request", id, action, payload }
    : { id, action, payload };

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingRequests.delete(id);
      reject(
        new Error(
          `Timed out after ${REQUEST_TIMEOUT_MS / 1000}s waiting for Spotify Desktop to respond to "${action}". ` +
            "Check that Spotify is responsive and not frozen."
        )
      );
    }, REQUEST_TIMEOUT_MS);

    pendingRequests.set(id, {
      resolve: (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      reject: (err) => {
        clearTimeout(timer);
        reject(err);
      },
    });

    targetSocket.send(JSON.stringify(outbound), (err) => {
      if (err) {
        clearTimeout(timer);
        pendingRequests.delete(id);
        reject(new Error(`Failed to send command to Spotify: ${err.message}`));
      }
    });
  });
}

function okResponse(data) {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
  };
}

async function runTool(fn) {
  try {
    return await fn();
  } catch (err) {
    return {
      isError: true,
      content: [{ type: "text", text: `Error: ${err?.message || String(err)}` }],
    };
  }
}

// ---------------------------------------------------------------------------
// 2. MCP Server & Tool Definitions (23 Tools)
// ---------------------------------------------------------------------------
const server = new McpServer({
  name: "spotify-spicetify-mcp",
  version: "1.0.0",
});

// --- Search & Discovery ---

server.tool(
  "search_tracks",
  "Search Spotify for tracks and return their name, artist(s), album, duration, and spotify:track URI.",
  {
    query: z.string().trim().min(1, "Search query cannot be empty").describe("Song title, artist, album, or search query"),
    limit: z.number().int().min(1).max(20).optional().default(5).describe("Maximum number of tracks to return (1-20, default 5)"),
  },
  async ({ query, limit }) =>
    runTool(async () => {
      const tracks = await callSpotify("search_tracks", { query, limit });
      if (!tracks || tracks.length === 0) {
        return okResponse({ query, count: 0, tracks: [], message: "No matching tracks found." });
      }
      return okResponse({ query, count: tracks.length, tracks });
    })
);

server.tool(
  "get_top_items",
  "Get the user's top Spotify tracks or artists over a time range to personalize recommendations and playlists.",
  {
    type: z.enum(["tracks", "artists"]).optional().default("tracks").describe("Whether to fetch top tracks or top artists"),
    time_range: z
      .enum(["short_term", "medium_term", "long_term"])
      .optional()
      .default("medium_term")
      .describe("short_term (~4 weeks), medium_term (~6 months), or long_term (all time)"),
    limit: z.number().int().min(1).max(50).optional().default(20).describe("Maximum items to return (1-50, default 20)"),
  },
  async ({ type, time_range, limit }) =>
    runTool(async () => okResponse(await callSpotify("get_top_items", { type, time_range, limit })))
);

server.tool(
  "get_recently_played",
  "Get the user's recently played tracks in Spotify.",
  {
    limit: z.number().int().min(1).max(50).optional().default(20).describe("Maximum recent tracks to return (1-50, default 20)"),
  },
  async ({ limit }) =>
    runTool(async () => okResponse(await callSpotify("get_recently_played", { limit })))
);

// --- Playlists ---

server.tool(
  "get_user_playlists",
  "List the current user's Spotify playlists (name, URI, folder path, and track count). Optionally filter by folder name.",
  {
    limit: z.number().int().min(1).max(100).optional().default(50).describe("Maximum number of playlists to return (1-100, default 50)"),
    folder: z.string().trim().min(1).optional().describe("Optional folder name or path to filter playlists by (case-insensitive)"),
  },
  async ({ limit, folder }) =>
    runTool(async () => {
      const playlists = await callSpotify("get_user_playlists", { limit, folder });
      return okResponse({ count: playlists.length, folder: folder || null, playlists });
    })
);

server.tool(
  "get_playlist_folders",
  "Inspect the user's Spotify playlist folder hierarchy (including nested subfolders and the playlists inside each folder).",
  {
    folder: z.string().trim().min(1).optional().describe("Optional folder name or path to inspect (case-insensitive); omit to return the full folder tree"),
  },
  async ({ folder }) =>
    runTool(async () => okResponse(await callSpotify("get_playlist_folders", { folder })))
);

server.tool(
  "move_playlists",
  "Move one or more Spotify playlists to the root library (omit targetFolderUri) or into a specific playlist folder.",
  {
    uris: z
      .array(z.string().regex(SPOTIFY_PLAYLIST_URI_RE, "Each URI must be a valid spotify:playlist:... URI"))
      .min(1, "Provide at least one playlist URI")
      .describe("Array of spotify:playlist:... URIs to move"),
    targetFolderUri: z
      .string()
      .regex(SPOTIFY_FOLDER_URI_RE, "targetFolderUri must be a valid Spotify folder URI (e.g. spotify:user:...:folder:...)")
      .nullable()
      .optional()
      .default(null)
      .describe("Destination folder URI, or omit/null to move playlists out to the root library"),
  },
  async ({ uris, targetFolderUri }) =>
    runTool(async () => okResponse(await callSpotify("move_playlists", { uris, targetFolderUri })))
);

server.tool(
  "create_folder",
  "Create a new playlist folder in Spotify Desktop.",
  {
    name: z.string().trim().min(1, "Folder name cannot be empty").describe("Name for the new playlist folder"),
  },
  async ({ name }) => runTool(async () => okResponse(await callSpotify("create_folder", { name })))
);

server.tool(
  "delete_folder",
  "Delete a Spotify playlist folder. By default, safely moves all playlists inside the folder out to the root library first before removing the folder.",
  {
    folderUri: z
      .string()
      .regex(SPOTIFY_FOLDER_URI_RE, "folderUri must be a valid Spotify folder URI (e.g. spotify:user:...:folder:...)")
      .describe("Spotify folder URI to delete (get it from get_playlist_folders)"),
    movePlaylistsToRoot: z
      .boolean()
      .optional()
      .default(true)
      .describe("Move all playlists inside the folder to the root library before deleting the folder (default true)"),
  },
  async ({ folderUri, movePlaylistsToRoot }) =>
    runTool(async () => okResponse(await callSpotify("delete_folder", { folderUri, movePlaylistsToRoot })))
);

server.tool(
  "get_playlist_tracks",
  "Read the tracks inside an existing Spotify playlist by its spotify:playlist:... URI.",
  {
    playlistUri: z
      .string()
      .regex(SPOTIFY_PLAYLIST_URI_RE, "playlistUri must be a valid spotify:playlist:... URI")
      .describe("Playlist URI (spotify:playlist:...)"),
    limit: z.number().int().min(1).max(100).optional().default(50).describe("Maximum tracks to return (1-100, default 50)"),
    offset: z.number().int().min(0).optional().default(0).describe("Pagination offset (default 0)"),
  },
  async ({ playlistUri, limit, offset }) =>
    runTool(async () => okResponse(await callSpotify("get_playlist_tracks", { playlistUri, limit, offset })))
);

server.tool(
  "create_playlist",
  "Create a new Spotify playlist with a title, optional description, and optional initial array of track URIs.",
  {
    name: z.string().trim().min(1, "Playlist name cannot be empty").describe("Title for the new playlist"),
    description: z.string().optional().default("").describe("Optional playlist description"),
    uris: z
      .array(z.string().regex(SPOTIFY_TRACK_URI_RE, "Each URI must be a valid spotify:track:... URI"))
      .optional()
      .default([])
      .describe("Optional array of spotify:track:... URIs to add immediately"),
  },
  async ({ name, description, uris }) =>
    runTool(async () => okResponse(await callSpotify("create_playlist", { name, description, uris })))
);

server.tool(
  "add_tracks_to_playlist",
  "Append one or more spotify:track:... URIs to an existing Spotify playlist.",
  {
    playlistUri: z
      .string()
      .regex(SPOTIFY_PLAYLIST_URI_RE, "playlistUri must be a valid spotify:playlist:... URI")
      .describe("Target playlist URI (spotify:playlist:...)"),
    uris: z
      .array(z.string().regex(SPOTIFY_TRACK_URI_RE, "Each URI must be a valid spotify:track:... URI"))
      .min(1, "Provide at least one track URI")
      .describe("Array of spotify:track:... URIs to append"),
  },
  async ({ playlistUri, uris }) =>
    runTool(async () => okResponse(await callSpotify("add_tracks_to_playlist", { playlistUri, uris })))
);

server.tool(
  "remove_tracks_from_playlist",
  "Remove one or more spotify:track:... URIs from an existing Spotify playlist.",
  {
    playlistUri: z
      .string()
      .regex(SPOTIFY_PLAYLIST_URI_RE, "playlistUri must be a valid spotify:playlist:... URI")
      .describe("Target playlist URI (spotify:playlist:...)"),
    uris: z
      .array(z.string().regex(SPOTIFY_TRACK_URI_RE, "Each URI must be a valid spotify:track:... URI"))
      .min(1, "Provide at least one track URI to remove")
      .describe("Array of spotify:track:... URIs to remove"),
  },
  async ({ playlistUri, uris }) =>
    runTool(async () => okResponse(await callSpotify("remove_tracks_from_playlist", { playlistUri, uris })))
);

// --- Library & Liked Songs ---

server.tool(
  "get_liked_songs",
  "Fetch the user's Liked Songs from their Spotify library.",
  {
    limit: z.number().int().min(1).max(50).optional().default(20).describe("Maximum liked tracks to return (1-50, default 20)"),
    offset: z.number().int().min(0).optional().default(0).describe("Pagination offset (default 0)"),
  },
  async ({ limit, offset }) =>
    runTool(async () => okResponse(await callSpotify("get_liked_songs", { limit, offset })))
);

server.tool(
  "toggle_like_track",
  "Like or unlike the currently playing track (or a specific spotify:track:... URI).",
  {
    uri: z
      .string()
      .regex(SPOTIFY_TRACK_URI_RE, "uri must be a valid spotify:track:... URI")
      .optional()
      .describe("Optional track URI; omit to target the currently playing track"),
    liked: z
      .boolean()
      .optional()
      .describe("Set true to like, false to unlike, or omit to toggle"),
  },
  async ({ uri, liked }) =>
    runTool(async () => okResponse(await callSpotify("toggle_like_track", { uri, liked })))
);

// --- Playback & Queue ---

server.tool(
  "get_now_playing",
  "Get the currently playing track, artist, album, progress, duration, volume, shuffle, repeat, and playback state.",
  {},
  async () => runTool(async () => okResponse(await callSpotify("get_now_playing")))
);

server.tool(
  "play_uri",
  "Start playing a Spotify track, album, playlist, artist, or episode URI in Spotify Desktop.",
  {
    uri: z
      .string()
      .regex(
        SPOTIFY_PLAYABLE_URI_RE,
        "URI must be a valid Spotify URI (e.g. spotify:track:..., spotify:album:..., spotify:playlist:...)"
      )
      .describe("Spotify URI to play (e.g. spotify:track:... or spotify:playlist:...)"),
  },
  async ({ uri }) => runTool(async () => okResponse(await callSpotify("play_uri", { uri })))
);

server.tool(
  "control_playback",
  "Control Spotify playback: pause, resume, skip to the next track, or go back to the previous track.",
  {
    action: z.enum(["pause", "resume", "next", "previous"]).describe("Playback command to execute"),
  },
  async ({ action }) => runTool(async () => okResponse(await callSpotify("control_playback", { action })))
);

server.tool(
  "add_to_queue",
  "Add one or more spotify:track:... URIs to the Spotify playback queue without interrupting the current song.",
  {
    uris: z
      .array(z.string().regex(SPOTIFY_TRACK_URI_RE, "Each URI must be a valid spotify:track:... URI"))
      .min(1, "Provide at least one track URI to queue")
      .describe("Array of spotify:track:... URIs to queue"),
  },
  async ({ uris }) => runTool(async () => okResponse(await callSpotify("add_to_queue", { uris })))
);

server.tool(
  "get_queue",
  "Inspect upcoming tracks in the current Spotify playback queue.",
  {
    limit: z.number().int().min(1).max(50).optional().default(20).describe("Maximum upcoming tracks to return (1-50, default 20)"),
  },
  async ({ limit }) => runTool(async () => okResponse(await callSpotify("get_queue", { limit })))
);

server.tool(
  "set_volume",
  "Set Spotify Desktop playback volume (0-100%) and/or mute state.",
  {
    volume: z.number().int().min(0).max(100).optional().describe("Volume percentage from 0 to 100"),
    mute: z.boolean().optional().describe("Set true to mute or false to unmute"),
  },
  async ({ volume, mute }) => {
    if (volume === undefined && mute === undefined) {
      return {
        isError: true,
        content: [{ type: "text", text: "Error: Provide at least one of `volume` (0-100) or `mute` (true/false)." }],
      };
    }
    return runTool(async () => okResponse(await callSpotify("set_volume", { volume, mute })));
  }
);

server.tool(
  "set_playback_modes",
  "Toggle shuffle and/or set repeat mode (off, context, track) in Spotify Desktop.",
  {
    shuffle: z.boolean().optional().describe("Enable (true) or disable (false) shuffle"),
    repeat: z.enum(["off", "context", "track"]).optional().describe("Repeat mode: off, context (playlist/album), or track"),
  },
  async ({ shuffle, repeat }) => {
    if (shuffle === undefined && repeat === undefined) {
      return {
        isError: true,
        content: [{ type: "text", text: "Error: Provide at least one of `shuffle` or `repeat`." }],
      };
    }
    return runTool(async () => okResponse(await callSpotify("set_playback_modes", { shuffle, repeat })));
  }
);

server.tool(
  "seek_to",
  "Seek to a specific timestamp (in milliseconds) in the currently playing Spotify track.",
  {
    position_ms: z.number().int().min(0).describe("Target playback position in milliseconds"),
  },
  async ({ position_ms }) => runTool(async () => okResponse(await callSpotify("seek_to", { position_ms })))
);

// --- Safety & Undo ---

server.tool(
  "undo_last_action",
  "Revert the last 1 to 10 mutating Spotify actions in this session (playlist edits, created playlists, likes, playback, queue, volume, shuffle/repeat, and seek).",
  {
    steps: z
      .number()
      .int()
      .min(1)
      .max(10)
      .optional()
      .default(1)
      .describe("Number of recent actions to revert in reverse order (1-10, default 1)"),
  },
  async ({ steps }) => runTool(async () => okResponse(await callSpotify("undo_last_action", { steps })))
);

// ---------------------------------------------------------------------------
// 3. Graceful Shutdown & Start Stdio Transport
// ---------------------------------------------------------------------------
function shutdown() {
  rejectAllPending("MCP server is shutting down.");
  try {
    wss?.close();
    relayClient?.close();
  } catch {
    // Ignore close errors during shutdown.
  }
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

const transport = new StdioServerTransport();
await server.connect(transport);
