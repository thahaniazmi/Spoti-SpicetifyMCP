// extension/mcp-bridge.js
// Spicetify extension that bridges Spotify Desktop's internal APIs to the local MCP server.

(function MCPBridge() {
  const HOST = "127.0.0.1";
  const PORT = 8974;
  const RECONNECT_DELAY_MS = 3000;

  // Wait until Spicetify's core APIs are fully hydrated by Spotify Desktop.
  if (
    !window.Spicetify?.Platform ||
    !window.Spicetify?.CosmosAsync ||
    !window.Spicetify?.Player
  ) {
    setTimeout(MCPBridge, 500);
    return;
  }

  let ws = null;
  let reconnectTimer = null;
  const MAX_UNDO_HISTORY = 30;
  const undoStack = [];

  function pushUndo(action, summary, undo) {
    undoStack.push({
      action,
      summary,
      timestamp: new Date().toISOString(),
      undo,
    });
    if (undoStack.length > MAX_UNDO_HISTORY) {
      undoStack.shift();
    }
  }

  /**
   * Format milliseconds as m:ss (e.g. 214000 -> "3:34").
   */
  function formatDuration(ms) {
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) {
      return "0:00";
    }
    const totalSeconds = Math.floor(ms / 1000);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}:${String(seconds).padStart(2, "0")}`;
  }

  /**
   * Extract the base62 ID from a Spotify URI (e.g. spotify:playlist:abc123 -> abc123).
   */
  function uriToId(uri) {
    return String(uri || "").split(":").pop();
  }

  /**
   * Normalize a track object from Web API / CosmosAsync into a compact MCP shape.
   */
  function formatTrack(track) {
    if (!track) return null;
    const durationMs = track.duration_ms ?? track.duration?.milliseconds ?? 0;
    const artists = Array.isArray(track.artists)
      ? track.artists.map((a) => a.name).join(", ")
      : "";
    return {
      name: track.name || "Unknown Track",
      artists,
      album: track.album?.name || "",
      duration: formatDuration(durationMs),
      duration_ms: durationMs,
      uri: track.uri || "",
    };
  }

  /**
   * Recursively collect playlist items from Spicetify's Rootlist tree, preserving folder paths.
   */
  function collectPlaylists(items, folderPath = "", out = []) {
    if (!Array.isArray(items)) return out;
    for (const item of items) {
      if (!item) continue;
      if (item.type === "playlist" && item.uri) {
        out.push({
          name: item.name || "Untitled Playlist",
          uri: item.uri,
          folder: folderPath || null,
          totalTracks: item.totalLength ?? item.tracks?.total ?? null,
        });
      } else if (item.type === "folder" && Array.isArray(item.items)) {
        const nextPath = folderPath
          ? `${folderPath} / ${item.name || "Untitled Folder"}`
          : item.name || "Untitled Folder";
        collectPlaylists(item.items, nextPath, out);
      }
    }
    return out;
  }

  /**
   * Recursively build a structured tree of playlist folders and their playlists.
   */
  function collectFolderTree(items, parentPath = "") {
    if (!Array.isArray(items)) return [];
    const folders = [];
    for (const item of items) {
      if (!item || item.type !== "folder") continue;
      const name = item.name || "Untitled Folder";
      const currentPath = parentPath ? `${parentPath} / ${name}` : name;
      const children = Array.isArray(item.items) ? item.items : [];

      const playlists = children
        .filter((child) => child?.type === "playlist" && child.uri)
        .map((pl) => ({
          name: pl.name || "Untitled Playlist",
          uri: pl.uri,
          totalTracks: pl.totalLength ?? pl.tracks?.total ?? null,
        }));

      const subfolders = collectFolderTree(children, currentPath);

      folders.push({
        name,
        uri: item.uri || "",
        path: currentPath,
        playlistCount: playlists.length,
        playlists,
        folders: subfolders,
      });
    }
    return folders;
  }

  /**
   * Flatten folder tree for filtering by folder name or path.
   */
  function findMatchingFolders(folders, queryLower, out = []) {
    for (const folder of folders) {
      if (
        folder.name.toLowerCase().includes(queryLower) ||
        folder.path.toLowerCase().includes(queryLower)
      ) {
        out.push(folder);
      } else if (folder.folders.length > 0) {
        findMatchingFolders(folder.folders, queryLower, out);
      }
    }
    return out;
  }

  /**
   * Find a folder node by exact URI inside the raw Rootlist tree.
   */
  function findFolderNodeByUri(items, folderUri) {
    if (!Array.isArray(items)) return null;
    for (const item of items) {
      if (!item || item.type !== "folder") continue;
      if (item.uri === folderUri) return item;
      const nested = findFolderNodeByUri(item.items, folderUri);
      if (nested) return nested;
    }
    return null;
  }

  /**
   * Move playlist/folder items in Spotify's RootlistAPI with signature fallback.
   */
  async function moveRootlistItems(RootlistAPI, uris, targetFolderUri = null) {
    if (!RootlistAPI?.move) {
      throw new Error(
        `Spicetify.Platform.RootlistAPI.move is unavailable. Available methods: ${Object.keys(RootlistAPI || {}).join(", ")}`
      );
    }

    const position = targetFolderUri
      ? { after: { uri: targetFolderUri } }
      : { before: "start" };

    // Primary signature: move([{ uri }, ...], position)
    try {
      await RootlistAPI.move(
        uris.map((uri) => ({ uri })),
        position
      );
      return;
    } catch (firstErr) {
      // Fallback signature for Spotify builds expecting string URIs directly.
      try {
        await RootlistAPI.move(uris, position);
        return;
      } catch {
        throw firstErr;
      }
    }
  }

  function scheduleReconnect() {
    if (reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, RECONNECT_DELAY_MS);
  }

  function connect() {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    try {
      ws = new WebSocket(`ws://${HOST}:${PORT}`);
    } catch (err) {
      console.warn("[MCP Bridge] Failed to create WebSocket:", err);
      scheduleReconnect();
      return;
    }

    ws.onopen = () => {
      console.log(`[MCP Bridge] Connected to local MCP server at ws://${HOST}:${PORT}`);
      ws.send(JSON.stringify({ type: "spotify_hello", version: "1.0.0" }));
    };

    ws.onmessage = async (event) => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch (err) {
        console.error("[MCP Bridge] Received invalid JSON:", err);
        return;
      }

      const { id, action, payload } = message;
      try {
        const result = await handleAction(action, payload || {});
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ id, ok: true, result }));
        }
      } catch (err) {
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              id,
              ok: false,
              error: err?.message || String(err),
            })
          );
        }
      }
    };

    ws.onerror = () => {
      // Errors are followed by onclose, which schedules reconnection.
    };

    ws.onclose = () => {
      ws = null;
      scheduleReconnect();
    };
  }

  /**
   * Dispatch an incoming MCP bridge command to Spotify's internal APIs.
   */
  async function handleAction(action, payload) {
    const { RootlistAPI, PlaylistAPI, LibraryAPI, PlayerAPI } = Spicetify.Platform || {};

    switch (action) {
      case "search_tracks": {
        const query = encodeURIComponent(payload.query);
        const limit = payload.limit || 5;
        const res = await Spicetify.CosmosAsync.get(
          `https://api.spotify.com/v1/search?q=${query}&type=track&limit=${limit}`
        );

        const items = res?.tracks?.items || [];
        return items.map(formatTrack).filter(Boolean);
      }

      case "create_playlist": {
        if (!RootlistAPI?.createPlaylist) {
          throw new Error(
            "Spicetify.Platform.RootlistAPI.createPlaylist is unavailable. Try running 'spicetify update && spicetify apply'."
          );
        }

        const { name, description = "", uris = [] } = payload;
        const created = await RootlistAPI.createPlaylist(name, { before: "start" });
        const playlistUri = typeof created === "string" ? created : created?.uri;
        if (!playlistUri) {
          throw new Error("Spotify created the playlist but did not return a playlist URI.");
        }

        if (description && PlaylistAPI?.updateDetails) {
          await PlaylistAPI.updateDetails(playlistUri, { description });
        }

        if (uris.length > 0) {
          if (!PlaylistAPI?.add) {
            throw new Error(
              "Playlist was created, but Spicetify.Platform.PlaylistAPI.add is unavailable."
            );
          }
          await PlaylistAPI.add(playlistUri, uris, { after: "end" });
        }

        pushUndo("create_playlist", `Remove created playlist "${name}" (${playlistUri})`, async () => {
          if (RootlistAPI?.remove) {
            await RootlistAPI.remove([{ uri: playlistUri }]);
          } else {
            await Spicetify.CosmosAsync.del(
              `https://api.spotify.com/v1/playlists/${uriToId(playlistUri)}/followers`
            );
          }
        });

        return {
          playlistUri,
          name,
          description,
          addedCount: uris.length,
        };
      }

      case "add_tracks_to_playlist": {
        if (!PlaylistAPI?.add) {
          throw new Error(
            "Spicetify.Platform.PlaylistAPI.add is unavailable. Try running 'spicetify update && spicetify apply'."
          );
        }

        const { playlistUri, uris } = payload;
        await PlaylistAPI.add(playlistUri, uris, { after: "end" });

        pushUndo(
          "add_tracks_to_playlist",
          `Remove ${uris.length} added track(s) from ${playlistUri}`,
          async () => {
            await Spicetify.CosmosAsync.del(
              `https://api.spotify.com/v1/playlists/${uriToId(playlistUri)}/tracks`,
              { tracks: uris.map((uri) => ({ uri })) }
            );
          }
        );

        return {
          playlistUri,
          addedCount: uris.length,
        };
      }

      case "remove_tracks_from_playlist": {
        const { playlistUri, uris } = payload;
        const playlistId = uriToId(playlistUri);

        // Use Spotify's Web API proxy via CosmosAsync so removal works by track URI without needing internal UIDs.
        await Spicetify.CosmosAsync.del(
          `https://api.spotify.com/v1/playlists/${playlistId}/tracks`,
          { tracks: uris.map((uri) => ({ uri })) }
        );

        pushUndo(
          "remove_tracks_from_playlist",
          `Re-add ${uris.length} removed track(s) to ${playlistUri}`,
          async () => {
            if (!PlaylistAPI?.add) {
              throw new Error("Spicetify.Platform.PlaylistAPI.add is unavailable to restore removed tracks.");
            }
            await PlaylistAPI.add(playlistUri, uris, { after: "end" });
          }
        );

        return {
          playlistUri,
          removedCount: uris.length,
        };
      }

      case "get_playlist_tracks": {
        const { playlistUri, limit = 50, offset = 0 } = payload;
        const playlistId = uriToId(playlistUri);

        if (PlaylistAPI?.getContents) {
          try {
            const contents = await PlaylistAPI.getContents(playlistUri, { limit, offset });
            if (Array.isArray(contents?.items)) {
              return {
                playlistUri,
                total: contents.totalLength ?? contents.items.length,
                tracks: contents.items.map((item) => formatTrack(item?.item || item)).filter(Boolean),
              };
            }
          } catch (err) {
            console.warn("[MCP Bridge] PlaylistAPI.getContents failed, falling back to CosmosAsync:", err);
          }
        }

        const res = await Spicetify.CosmosAsync.get(
          `https://api.spotify.com/v1/playlists/${playlistId}/tracks?limit=${Math.min(limit, 100)}&offset=${offset}`
        );
        return {
          playlistUri,
          total: res?.total ?? 0,
          tracks: (res?.items || []).map((entry) => formatTrack(entry?.track)).filter(Boolean),
        };
      }

      case "get_user_playlists": {
        const limit = payload.limit || 50;
        const folderFilter = payload.folder ? payload.folder.toLowerCase() : null;

        if (RootlistAPI?.getContents) {
          try {
            const contents = await RootlistAPI.getContents();
            let playlists = collectPlaylists(contents?.items || []);
            if (folderFilter) {
              playlists = playlists.filter(
                (pl) => pl.folder && pl.folder.toLowerCase().includes(folderFilter)
              );
              return playlists.slice(0, limit);
            }
            if (playlists.length > 0) {
              return playlists.slice(0, limit);
            }
          } catch (err) {
            console.warn("[MCP Bridge] RootlistAPI.getContents failed, falling back to CosmosAsync:", err);
          }
        }

        if (folderFilter) {
          throw new Error(
            "Spicetify.Platform.RootlistAPI.getContents is unavailable, so folder filtering cannot be performed."
          );
        }

        const res = await Spicetify.CosmosAsync.get(
          `https://api.spotify.com/v1/me/playlists?limit=${Math.min(limit, 50)}`
        );
        return (res?.items || []).map((pl) => ({
          name: pl.name || "Untitled Playlist",
          uri: pl.uri,
          folder: null,
          totalTracks: pl.tracks?.total ?? null,
        }));
      }

      case "get_playlist_folders": {
        if (!RootlistAPI?.getContents) {
          throw new Error(
            "Spicetify.Platform.RootlistAPI.getContents is unavailable. Try running 'spicetify update && spicetify apply'."
          );
        }

        const contents = await RootlistAPI.getContents();
        const rootItems = contents?.items || [];
        const allFolders = collectFolderTree(rootItems);
        const rootPlaylistsCount = rootItems.filter((item) => item?.type === "playlist").length;

        if (payload.folder) {
          const matches = findMatchingFolders(allFolders, payload.folder.toLowerCase());
          return {
            query: payload.folder,
            folderCount: matches.length,
            folders: matches,
          };
        }

        return {
          folderCount: allFolders.length,
          rootPlaylistsCount,
          folders: allFolders,
        };
      }

      case "move_playlists": {
        const { uris, targetFolderUri = null } = payload;
        if (!RootlistAPI?.getContents) {
          throw new Error("Spicetify.Platform.RootlistAPI.getContents is unavailable.");
        }

        // Snapshot current parent folders for undo before moving.
        const beforeContents = await RootlistAPI.getContents();
        const prevParents = new Map();
        const mapParents = (items, parentUri = null) => {
          if (!Array.isArray(items)) return;
          for (const item of items) {
            if (!item) continue;
            if (item.type === "playlist" && item.uri) {
              prevParents.set(item.uri, parentUri);
            } else if (item.type === "folder" && Array.isArray(item.items)) {
              mapParents(item.items, item.uri || null);
            }
          }
        };
        mapParents(beforeContents?.items || []);

        await moveRootlistItems(RootlistAPI, uris, targetFolderUri);

        pushUndo(
          "move_playlists",
          `Restore ${uris.length} moved playlist(s) to previous location`,
          async () => {
            const grouped = new Map();
            for (const uri of uris) {
              const prev = prevParents.get(uri) || null;
              if (!grouped.has(prev)) grouped.set(prev, []);
              grouped.get(prev).push(uri);
            }
            for (const [prevFolder, groupUris] of grouped.entries()) {
              await moveRootlistItems(RootlistAPI, groupUris, prevFolder);
            }
          }
        );

        return {
          movedCount: uris.length,
          targetFolderUri,
          uris,
        };
      }

      case "create_folder": {
        if (!RootlistAPI?.createFolder) {
          throw new Error(
            `Spicetify.Platform.RootlistAPI.createFolder is unavailable. Available methods: ${Object.keys(RootlistAPI || {}).join(", ")}`
          );
        }

        const { name } = payload;
        const created = await RootlistAPI.createFolder(name, { before: "start" });
        const folderUri = typeof created === "string" ? created : created?.uri || "";

        if (folderUri) {
          pushUndo("create_folder", `Delete created folder "${name}" (${folderUri})`, async () => {
            if (RootlistAPI?.remove) {
              await RootlistAPI.remove([{ uri: folderUri }]);
            }
          });
        }

        return { name, folderUri };
      }

      case "delete_folder": {
        if (!RootlistAPI?.getContents || !RootlistAPI?.remove) {
          throw new Error(
            `Spicetify.Platform.RootlistAPI.remove is unavailable. Available methods: ${Object.keys(RootlistAPI || {}).join(", ")}`
          );
        }

        const { folderUri, movePlaylistsToRoot = true } = payload;
        const contents = await RootlistAPI.getContents();
        const folderNode = findFolderNodeByUri(contents?.items || [], folderUri);

        if (!folderNode) {
          throw new Error(`Folder not found: ${folderUri}`);
        }

        const folderName = folderNode.name || "Untitled Folder";
        const nestedPlaylists = collectPlaylists(folderNode.items || []).map((pl) => pl.uri);

        if (nestedPlaylists.length > 0 && movePlaylistsToRoot) {
          await moveRootlistItems(RootlistAPI, nestedPlaylists, null);
        }

        await RootlistAPI.remove([{ uri: folderUri }]);

        pushUndo(
          "delete_folder",
          `Recreate folder "${folderName}" and move ${nestedPlaylists.length} playlist(s) back`,
          async () => {
            if (!RootlistAPI?.createFolder) {
              throw new Error("RootlistAPI.createFolder is unavailable to restore deleted folder.");
            }
            const recreated = await RootlistAPI.createFolder(folderName, { before: "start" });
            const newFolderUri = typeof recreated === "string" ? recreated : recreated?.uri;
            if (newFolderUri && nestedPlaylists.length > 0) {
              await moveRootlistItems(RootlistAPI, nestedPlaylists, newFolderUri);
            }
          }
        );

        return {
          deletedFolderUri: folderUri,
          folderName,
          movedPlaylistsToRoot: movePlaylistsToRoot ? nestedPlaylists.length : 0,
        };
      }

      case "get_now_playing": {
        const item = Spicetify.Player.data?.item || Spicetify.Player.data?.track;
        if (!item) {
          return {
            is_playing: false,
            track: null,
          };
        }

        const progressMs = Spicetify.Player.getProgress?.() ?? 0;
        const durationMs = Spicetify.Player.getDuration?.() ?? item.duration?.milliseconds ?? 0;
        const artists = Array.isArray(item.artists)
          ? item.artists.map((a) => a.name).join(", ")
          : item.metadata?.artist_name || "";

        return {
          is_playing: Boolean(Spicetify.Player.isPlaying?.()),
          shuffle: Boolean(Spicetify.Player.getShuffle?.()),
          repeat: ["off", "context", "track"][Spicetify.Player.getRepeat?.() ?? 0] || "off",
          volume: Math.round((Spicetify.Player.getVolume?.() ?? 0) * 100),
          track: {
            name: item.name || item.metadata?.title || "Unknown Track",
            artists,
            album: item.album?.name || item.metadata?.album_title || "",
            uri: item.uri || "",
            progress: formatDuration(progressMs),
            progress_ms: progressMs,
            duration: formatDuration(durationMs),
            duration_ms: durationMs,
          },
        };
      }

      case "play_uri": {
        const prevItem = Spicetify.Player.data?.item || Spicetify.Player.data?.track;
        const prevUri = prevItem?.uri || null;
        const prevProgressMs = Spicetify.Player.getProgress?.() ?? 0;
        const prevPlaying = Boolean(Spicetify.Player.isPlaying?.());

        await Spicetify.Player.playUri(payload.uri);

        pushUndo(
          "play_uri",
          prevUri ? `Restore previous track (${prevUri})` : "Pause playback",
          async () => {
            if (prevUri) {
              await Spicetify.Player.playUri(prevUri);
              if (prevProgressMs > 0) {
                Spicetify.Player.seek(prevProgressMs);
              }
              if (!prevPlaying) {
                Spicetify.Player.pause();
              }
            } else {
              Spicetify.Player.pause();
            }
          }
        );

        return {
          playing: true,
          uri: payload.uri,
        };
      }

      case "control_playback": {
        const prevItem = Spicetify.Player.data?.item || Spicetify.Player.data?.track;
        const prevUri = prevItem?.uri || null;
        const prevProgressMs = Spicetify.Player.getProgress?.() ?? 0;

        switch (payload.action) {
          case "pause":
            Spicetify.Player.pause();
            pushUndo("control_playback", "Resume playback", async () => {
              Spicetify.Player.play();
            });
            break;
          case "resume":
            Spicetify.Player.play();
            pushUndo("control_playback", "Pause playback", async () => {
              Spicetify.Player.pause();
            });
            break;
          case "next":
            Spicetify.Player.next();
            pushUndo("control_playback", "Go back to previous track", async () => {
              if (prevUri) {
                await Spicetify.Player.playUri(prevUri);
                if (prevProgressMs > 0) Spicetify.Player.seek(prevProgressMs);
              } else {
                Spicetify.Player.back();
              }
            });
            break;
          case "previous":
            Spicetify.Player.back();
            pushUndo("control_playback", "Return to track before skipping back", async () => {
              if (prevUri) {
                await Spicetify.Player.playUri(prevUri);
                if (prevProgressMs > 0) Spicetify.Player.seek(prevProgressMs);
              } else {
                Spicetify.Player.next();
              }
            });
            break;
          default:
            throw new Error(`Unsupported playback action: ${payload.action}`);
        }

        return {
          action: payload.action,
          ok: true,
        };
      }

      case "add_to_queue": {
        const { uris } = payload;
        const items = uris.map((uri) => ({ uri }));
        if (typeof Spicetify.addToQueue === "function") {
          await Spicetify.addToQueue(items);
        } else if (PlayerAPI?.addToQueue) {
          await PlayerAPI.addToQueue(items);
        } else {
          throw new Error("Queue API is unavailable in this Spotify version.");
        }

        pushUndo("add_to_queue", `Remove ${uris.length} queued track(s)`, async () => {
          if (typeof Spicetify.removeFromQueue === "function") {
            await Spicetify.removeFromQueue(items);
          } else if (PlayerAPI?.removeFromQueue) {
            await PlayerAPI.removeFromQueue(items);
          } else {
            throw new Error("Spotify Desktop does not expose removeFromQueue in this version.");
          }
        });

        return { queuedCount: uris.length, uris };
      }

      case "get_queue": {
        const limit = payload.limit || 20;
        const nextTracks = Spicetify.Queue?.nextTracks || [];
        const tracks = nextTracks
          .map((entry) => {
            const ct = entry?.contextTrack || entry;
            if (!ct?.uri || ct.uri.startsWith("spotify:delimiter")) return null;
            const durationMs = Number(ct.metadata?.duration ?? 0);
            return {
              name: ct.metadata?.title || ct.name || "Unknown Track",
              artists: ct.metadata?.artist_name || "",
              album: ct.metadata?.album_title || "",
              duration: formatDuration(durationMs),
              duration_ms: durationMs,
              uri: ct.uri,
            };
          })
          .filter(Boolean)
          .slice(0, limit);

        return { count: tracks.length, queue: tracks };
      }

      case "set_volume": {
        const prevVolume = Spicetify.Player.getVolume?.() ?? 0;
        const prevMuted = Boolean(Spicetify.Player.getMute?.());

        if (typeof payload.mute === "boolean" && Spicetify.Player.setMute) {
          Spicetify.Player.setMute(payload.mute);
        }
        if (typeof payload.volume === "number" && Spicetify.Player.setVolume) {
          Spicetify.Player.setVolume(Math.max(0, Math.min(1, payload.volume / 100)));
        }

        pushUndo(
          "set_volume",
          `Restore volume to ${Math.round(prevVolume * 100)}% (muted: ${prevMuted})`,
          async () => {
            if (Spicetify.Player.setMute) Spicetify.Player.setMute(prevMuted);
            if (Spicetify.Player.setVolume) Spicetify.Player.setVolume(prevVolume);
          }
        );

        const appliedVolume =
          typeof payload.volume === "number"
            ? Math.max(0, Math.min(100, payload.volume))
            : Math.round(prevVolume * 100);
        const appliedMuted =
          typeof payload.mute === "boolean" ? payload.mute : prevMuted;
        return {
          volume: appliedVolume,
          muted: appliedMuted,
        };
      }

      case "set_playback_modes": {
        const prevShuffle = Boolean(Spicetify.Player.getShuffle?.());
        const prevRepeatNum = Spicetify.Player.getRepeat?.() ?? 0;
        const prevRepeat = ["off", "context", "track"][prevRepeatNum] || "off";

        if (typeof payload.shuffle === "boolean" && Spicetify.Player.setShuffle) {
          Spicetify.Player.setShuffle(payload.shuffle);
        }
        if (payload.repeat && Spicetify.Player.setRepeat) {
          const repeatMap = { off: 0, context: 1, track: 2 };
          Spicetify.Player.setRepeat(repeatMap[payload.repeat]);
        }

        pushUndo(
          "set_playback_modes",
          `Restore shuffle=${prevShuffle}, repeat=${prevRepeat}`,
          async () => {
            if (Spicetify.Player.setShuffle) Spicetify.Player.setShuffle(prevShuffle);
            if (Spicetify.Player.setRepeat) Spicetify.Player.setRepeat(prevRepeatNum);
          }
        );

        return {
          shuffle: typeof payload.shuffle === "boolean" ? payload.shuffle : prevShuffle,
          repeat: payload.repeat || prevRepeat,
        };
      }

      case "seek_to": {
        const prevPositionMs = Spicetify.Player.getProgress?.() ?? 0;
        const { position_ms } = payload;
        Spicetify.Player.seek(position_ms);

        pushUndo("seek_to", `Seek back to ${formatDuration(prevPositionMs)}`, async () => {
          Spicetify.Player.seek(prevPositionMs);
        });

        return {
          position_ms,
          position: formatDuration(position_ms),
        };
      }

      case "get_liked_songs": {
        const { limit = 20, offset = 0 } = payload;
        const res = await Spicetify.CosmosAsync.get(
          `https://api.spotify.com/v1/me/tracks?limit=${Math.min(limit, 50)}&offset=${offset}`
        );
        return {
          total: res?.total ?? 0,
          tracks: (res?.items || [])
            .map((entry) => {
              const formatted = formatTrack(entry?.track);
              return formatted ? { ...formatted, added_at: entry.added_at || null } : null;
            })
            .filter(Boolean),
        };
      }

      case "toggle_like_track": {
        const currentUri = Spicetify.Player.data?.item?.uri || Spicetify.Player.data?.track?.uri;
        const targetUri = payload.uri || currentUri;

        if (!targetUri) {
          throw new Error("No track URI provided and nothing is currently playing.");
        }

        let targetLiked = payload.liked;
        if (typeof targetLiked !== "boolean") {
          if (targetUri === currentUri && typeof Spicetify.Player.getHeart === "function") {
            targetLiked = !Spicetify.Player.getHeart();
          } else if (LibraryAPI?.contains) {
            const [isSaved] = await LibraryAPI.contains(targetUri);
            targetLiked = !isSaved;
          } else {
            targetLiked = true;
          }
        }

        if (LibraryAPI?.add && LibraryAPI?.remove) {
          if (targetLiked) {
            await LibraryAPI.add({ uris: [targetUri] });
          } else {
            await LibraryAPI.remove({ uris: [targetUri] });
          }
        } else if (targetUri === currentUri && Spicetify.Player.setHeart) {
          Spicetify.Player.setHeart(targetLiked);
        } else {
          throw new Error("LibraryAPI is unavailable in this Spotify version.");
        }

        const prevLiked = !targetLiked;
        pushUndo(
          "toggle_like_track",
          `${prevLiked ? "Like" : "Unlike"} ${targetUri}`,
          async () => {
            if (LibraryAPI?.add && LibraryAPI?.remove) {
              if (prevLiked) {
                await LibraryAPI.add({ uris: [targetUri] });
              } else {
                await LibraryAPI.remove({ uris: [targetUri] });
              }
            } else if (targetUri === currentUri && Spicetify.Player.setHeart) {
              Spicetify.Player.setHeart(prevLiked);
            }
          }
        );

        return { uri: targetUri, liked: targetLiked };
      }

      case "undo_last_action": {
        const steps = Math.max(1, Math.min(payload.steps || 1, 10));
        if (undoStack.length === 0) {
          return {
            undoneCount: 0,
            undone: [],
            remainingUndoSteps: 0,
            message: "Nothing to undo in this session.",
          };
        }

        const undone = [];
        for (let i = 0; i < steps && undoStack.length > 0; i++) {
          const entry = undoStack.pop();
          try {
            await entry.undo();
            undone.push({
              action: entry.action,
              summary: entry.summary,
              timestamp: entry.timestamp,
            });
          } catch (err) {
            // Put the entry back if undo failed so the user doesn't lose it.
            undoStack.push(entry);
            throw new Error(`Failed to undo "${entry.action}" (${entry.summary}): ${err?.message || err}`);
          }
        }

        return {
          undoneCount: undone.length,
          undone,
          remainingUndoSteps: undoStack.length,
        };
      }

      case "get_top_items": {
        const { type = "tracks", time_range = "medium_term", limit = 20 } = payload;
        const res = await Spicetify.CosmosAsync.get(
          `https://api.spotify.com/v1/me/top/${type}?time_range=${time_range}&limit=${Math.min(limit, 50)}`
        );

        const items =
          type === "artists"
            ? (res?.items || []).map((a) => ({
                name: a.name,
                genres: a.genres || [],
                popularity: a.popularity ?? null,
                uri: a.uri,
              }))
            : (res?.items || []).map(formatTrack).filter(Boolean);

        return { type, time_range, count: items.length, items };
      }

      case "get_recently_played": {
        const { limit = 20 } = payload;
        const res = await Spicetify.CosmosAsync.get(
          `https://api.spotify.com/v1/me/player/recently-played?limit=${Math.min(limit, 50)}`
        );
        const tracks = (res?.items || [])
          .map((entry) => {
            const formatted = formatTrack(entry?.track);
            return formatted ? { ...formatted, played_at: entry.played_at || null } : null;
          })
          .filter(Boolean);

        return { count: tracks.length, tracks };
      }

      default:
        throw new Error(`Unknown action: ${action}`);
    }
  }

  connect();
})();
