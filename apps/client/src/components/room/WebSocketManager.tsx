"use client";
import { getAdminToken, setAdminToken } from "@/lib/adminToken";
import { useClientId } from "@/hooks/useClientId";
import { useNtpHeartbeat } from "@/hooks/useNtpHeartbeat";
import { useWebSocketReconnection } from "@/hooks/useWebSocketReconnection";
import { IS_DEMO_MODE } from "@/lib/demo";
import { getUserLocation } from "@/lib/ip";
import { getWsUrl } from "@/lib/urls";
import { useChatStore } from "@/store/chat";
import { mapAudio } from "@/lib/mapAudio";
import { useGlobalStore } from "@/store/global";
import { useMapStore } from "@/store/map";
import { useRoomStore } from "@/store/room";
import { validateProbePair, getProbeStats, NTPMeasurement } from "@/utils/ntp";
import { sendWSRequest } from "@/utils/ws";
import {
  ClientActionEnum,
  epochNow,
  NTPResponseMessageType,
  type RoomTypeValue,
  WSResponseSchema,
} from "@beatsync/shared";
import { useEffect } from "react";

/**
 * Process an NTP_RESPONSE into a measurement and attempt to complete a probe pair.
 * Returns a ProbePairResult if both probes in the pair have been received and validated,
 * or null if still waiting for the second probe or the pair was impure.
 */
const handleNTPResponse = (response: NTPResponseMessageType): NTPMeasurement | null => {
  const t3 = epochNow();
  const { t0, t1, t2, probeGroupId, probeGroupIndex } = response;

  const clockOffset = (t1 - t0 + (t2 - t3)) / 2;
  const roundTripDelay = t3 - t0 - (t2 - t1);
  const measurement: NTPMeasurement = { t0, t1, t2, t3, roundTripDelay, clockOffset };

  return validateProbePair({ measurement, probeGroupId, probeGroupIndex });
};

interface WebSocketManagerProps {
  roomId: string;
  username: string;
  /** Which room type the URL wanted. Forwarded to the server as a query param. */
  requestedRoomType?: RoomTypeValue;
}

// No longer need the props interface
export const WebSocketManager = ({ roomId, username, requestedRoomType }: WebSocketManagerProps) => {
  // Get PostHog client ID
  const { clientId } = useClientId();

  // Room state
  const isLoadingRoom = useRoomStore((state) => state.isLoadingRoom);

  // WebSocket and audio state
  const setSocket = useGlobalStore((state) => state.setSocket);
  const socket = useGlobalStore((state) => state.socket);
  const schedulePlay = useGlobalStore((state) => state.schedulePlay);
  const schedulePause = useGlobalStore((state) => state.schedulePause);
  const processSpatialConfig = useGlobalStore((state) => state.processSpatialConfig);
  const addProbePairResult = useGlobalStore((state) => state.addProbePairResult);
  const setConnectedClients = useGlobalStore((state) => state.setConnectedClients);
  const isSpatialAudioEnabled = useGlobalStore((state) => state.isSpatialAudioEnabled);
  const setIsSpatialAudioEnabled = useGlobalStore((state) => state.setIsSpatialAudioEnabled);
  const processStopSpatialAudio = useGlobalStore((state) => state.processStopSpatialAudio);
  const processGlobalVolumeConfig = useGlobalStore((state) => state.processGlobalVolumeConfig);
  const processLowPassConfig = useGlobalStore((state) => state.processLowPassConfig);
  const processMetronomeConfig = useGlobalStore((state) => state.processMetronomeConfig);
  const handleSetAudioSources = useGlobalStore((state) => state.handleSetAudioSources);
  const setPlaybackControlsPermissions = useGlobalStore((state) => state.setPlaybackControlsPermissions);
  const setActiveStreamJobs = useGlobalStore((state) => state.setActiveStreamJobs);
  const setMessages = useChatStore((state) => state.setMessages);
  const handleLoadAudioSource = useGlobalStore((state) => state.handleLoadAudioSource);

  // Use the NTP heartbeat hook
  const { startHeartbeat, stopHeartbeat, markNTPResponseReceived } = useNtpHeartbeat({
    onConnectionStale: () => {
      const currentSocket = useGlobalStore.getState().socket;
      if (currentSocket && currentSocket.readyState === WebSocket.OPEN) {
        currentSocket.close();
      }
    },
  });

  // Use the WebSocket reconnection hook
  const {
    onConnectionOpen,
    scheduleReconnection,
    cleanup: cleanupReconnection,
  } = useWebSocketReconnection({
    createConnection: () => createConnection(),
  });

  // Cache secrets from page URL (don't change across reconnections)
  const isClient = typeof window !== "undefined";
  const searchParams = isClient ? new URLSearchParams(window.location.search) : null;
  const adminSecret = searchParams?.get("admin") ?? null;
  // Check URL param first, then localStorage (set once via: localStorage.setItem("creatorSecret", "..."))
  const creatorSecret = searchParams?.get("creator") ?? (isClient ? localStorage.getItem("creatorSecret") : null);
  const adminParam = adminSecret ? `&admin=${encodeURIComponent(adminSecret)}` : "";
  const creatorParam = creatorSecret ? `&creator=${encodeURIComponent(creatorSecret)}` : "";
  const roomTypeParam = requestedRoomType ? `&roomType=${encodeURIComponent(requestedRoomType)}` : "";
  // Shared-link elevation: ?roomAdminToken= on the PAGE URL wins over
  // localStorage so a fresh device can join as co-curator. We don't persist it
  // here — if the server accepts it, it unicasts SET_ADMIN_TOKEN back and the
  // handler below stores it, so a bogus URL token never pollutes localStorage.
  const urlRoomAdminToken = searchParams?.get("roomAdminToken") ?? null;

  const createConnection = () => {
    // Re-read the room's admin token each connect — it may have just been issued
    // (SET_ADMIN_TOKEN) so a reconnect re-presents it and keeps the curator admin.
    const roomAdminToken = urlRoomAdminToken ?? (roomId ? getAdminToken(roomId) : null);
    const adminTokenParam = roomAdminToken ? `&roomAdminToken=${encodeURIComponent(roomAdminToken)}` : "";
    const SOCKET_URL = `${getWsUrl()}?roomId=${roomId}&username=${username}&clientId=${clientId}${adminParam}${creatorParam}${roomTypeParam}${adminTokenParam}`;
    console.log("Creating new WS connection to", SOCKET_URL);

    // Clear previous connection if it exists
    if (socket) {
      console.log("Clearing previous connection");
      socket.onclose = () => {};
      socket.onerror = () => {};
      socket.onmessage = () => {};
      socket.onopen = () => {};
      socket.close();
    }

    const ws = new WebSocket(SOCKET_URL);

    setSocket(ws);

    ws.onopen = async () => {
      console.log("Websocket onopen fired.");

      // Reset reconnection state
      onConnectionOpen();

      // Start NTP heartbeat
      startHeartbeat();

      // Skip IP geolocation in demo mode (no internet)
      if (!IS_DEMO_MODE) {
        try {
          const location = await getUserLocation();

          sendWSRequest({
            ws,
            request: {
              type: ClientActionEnum.enum.SEND_IP,
              location,
            },
          });
        } catch (e) {
          console.error("Failed to geolocate IP", e);
        }
      }
    };

    // This onclose event will only fire on unwanted websocket disconnects:
    // - Network chnage
    // - Server restart
    // So we should try to reconnect.
    ws.onclose = () => {
      console.log("Websocket closed unexpectedly");
      // Stop NTP heartbeat
      stopHeartbeat();

      // Clear NTP measurements on new connection to avoid stale data
      useGlobalStore.getState().onConnectionReset();

      // Schedule reconnection with exponential backoff
      scheduleReconnection();
    };

    // TODO: Refactor into exhaustive handler registry
    ws.onmessage = async (msg) => {
      // Update last message received time for connection health
      useGlobalStore.setState({ lastMessageReceivedTime: Date.now() });

      const response = WSResponseSchema.parse(JSON.parse(msg.data));

      if (response.type === "NTP_RESPONSE") {
        const pairResult = handleNTPResponse(response);
        if (pairResult) {
          addProbePairResult(pairResult);
        }
        // Always refresh probe stats so UI shows sent/pure/impure counts in real time
        useGlobalStore.setState({ probeStats: getProbeStats() });

        // Mark that we received an NTP response (for staleness detection)
        markNTPResponseReceived();
      } else if (response.type === "SET_ADMIN_TOKEN") {
        // Persist the recoverable admin token so we re-present it on reconnect.
        if (roomId) setAdminToken(roomId, response.token);
      } else if (response.type === "ROOM_EVENT") {
        const { event } = response;
        console.log("Room event:", event);

        if (event.type === "CLIENT_CHANGE") {
          setConnectedClients(event.clients);
        } else if (event.type === "SET_AUDIO_SOURCES") {
          handleSetAudioSources(event);
        } else if (event.type === "SET_PLAYBACK_CONTROLS") {
          setPlaybackControlsPermissions(event.permissions);
        } else if (event.type === "CHAT_UPDATE") {
          // Handle chat messages
          setMessages(event.messages, event.isFullSync, event.newestId);
        } else if (event.type === "LOAD_AUDIO_SOURCE") {
          // Shape-scoped loads belong to the map audio engine. The audio-room engine
          // only handles unscoped loads. Only fetch/decode zones near this listener;
          // far-away zones ACK immediately so we don't stall the 3s load gate for
          // in-range listeners or blow mobile Safari's RAM budget (#138).
          if (event.contextId) {
            if (mapAudio.isShapeInRange(event.contextId)) {
              void mapAudio.loadAudioForShape(event.contextId, event.audioSourceToPlay.url);
            } else {
              mapAudio.ackOutOfRangeLoad(event.contextId, event.audioSourceToPlay.url);
            }
          } else {
            handleLoadAudioSource(event);
          }
        } else if (event.type === "ROOM_TYPE_INFO") {
          // Authoritative room-type info from the server. Wins over the URL hint.
          useRoomStore.getState().setRoomType(event.roomType);
          if (event.mapMetadata) useRoomStore.getState().setMapMetadata(event.mapMetadata);
          useRoomStore.getState().setRoomName(event.roomName);
          if (event.defaultTileLayerId) useRoomStore.getState().setDefaultTileLayerId(event.defaultTileLayerId);
        } else if (event.type === "MAP_METADATA_UPDATE") {
          useRoomStore.getState().setMapMetadata(event.metadata);
        } else if (event.type === "ROOM_NAME_UPDATE") {
          useRoomStore.getState().setRoomName(event.roomName);
        } else if (event.type === "DEFAULT_TILE_LAYER_UPDATE") {
          useRoomStore.getState().setDefaultTileLayerId(event.tileLayerId);
        } else if (event.type === "SHAPES_UPDATE") {
          useMapStore.getState().setShapes(event.shapes);
        } else if (event.type === "PLAYLISTS_UPDATE") {
          // Full per-context playlist snapshot. The audio-room dashboard still
          // reads via the existing audioSources/playbackState path; map-room
          // UI (and any future multi-context UI) reads per-context tracks from
          // state.playlists.
          //
          // Before swapping in the new snapshot, find any context whose
          // playback transitioned from playing → paused (e.g. server-side
          // REMOVE_TRACK_FROM_CONTEXT cleared the playing track) and stop the
          // matching mapAudio chain. Without this, removing the playing track
          // leaves the source node running locally even though the UI shows
          // paused.
          const previousPlaylists = useGlobalStore.getState().playlists;
          for (const incoming of event.playlists) {
            const prev = previousPlaylists.get(incoming.id);
            const wasPlaying = prev?.playbackState.type === "playing";
            const nowPaused = incoming.playbackState.type !== "playing";
            if (wasPlaying && nowPaused) {
              mapAudio.pauseShape(incoming.id);
            }
          }
          useGlobalStore.getState().setPlaylists(event.playlists);
        } else if (event.type === "CONTEXT_LOOP_UPDATE") {
          useGlobalStore.getState().setContextLoop(event.contextId, event.loop);
        }
      } else if (response.type === "SCHEDULED_ACTION") {
        // handle scheduling action
        console.log("Received scheduled action:", response);
        const { scheduledAction, serverTimeToExecute } = response;

        if (scheduledAction.type === "PLAY") {
          if (scheduledAction.contextId) {
            // playbackRate rides on SYNC_ZONES reschedules and rate-preserving
            // resumes; absent means normal speed (and resets any prior sync rate).
            const playbackRate = scheduledAction.playbackRate ?? 1;
            // Always mirror the playing state into the client's playlists map so
            // the UI (Queue selection, EnsembleControls counter) updates AND so
            // MapRoom's proximity effect can start playback on walk-in.
            useGlobalStore.getState().setContextPlayback(scheduledAction.contextId, {
              type: "playing",
              audioSource: scheduledAction.audioSource,
              serverTimeToExecute,
              trackPositionSeconds: scheduledAction.trackTimeSeconds,
              playbackRate,
            });
            // Only decode/play locally when the listener is within range (or
            // already playing this zone, e.g. SYNC_ZONES reschedule). Skipping
            // out-of-range zones stops late-join sync bursts and Play All from
            // downloading every zone in a 14-zone room (#138).
            if (
              mapAudio.isShapeInRange(scheduledAction.contextId) ||
              mapAudio.isShapePlaying(scheduledAction.contextId)
            ) {
              mapAudio.playShape(
                scheduledAction.contextId,
                scheduledAction.audioSource,
                scheduledAction.trackTimeSeconds,
                serverTimeToExecute,
                playbackRate
              );
            }
          } else {
            schedulePlay({
              trackTimeSeconds: scheduledAction.trackTimeSeconds,
              targetServerTime: serverTimeToExecute,
              audioSource: scheduledAction.audioSource,
            });
          }
        } else if (scheduledAction.type === "PAUSE") {
          if (scheduledAction.contextId) {
            mapAudio.pauseShape(scheduledAction.contextId);
            // trackTimeSeconds carries the position captured at the shared pause
            // instant (Pause All) — mirror it so the Resume All button can see
            // which zones are resumable. Without it the mirror keeps the stale
            // position from the last PLAY (0 for zones started from the top).
            useGlobalStore.getState().setContextPlayback(scheduledAction.contextId, {
              type: "paused",
              audioSource: scheduledAction.audioSource,
              trackPositionSeconds: scheduledAction.trackTimeSeconds,
              serverTimeToExecute,
            });
          } else {
            schedulePause({ targetServerTime: serverTimeToExecute });
          }
        } else if (scheduledAction.type === "SPATIAL_CONFIG") {
          processSpatialConfig(scheduledAction);
          if (!isSpatialAudioEnabled) {
            setIsSpatialAudioEnabled(true);
          }
        } else if (scheduledAction.type === "STOP_SPATIAL_AUDIO") {
          processStopSpatialAudio();
        } else if (scheduledAction.type === "GLOBAL_VOLUME_CONFIG") {
          processGlobalVolumeConfig(scheduledAction);
        } else if (scheduledAction.type === "LOW_PASS_CONFIG") {
          processLowPassConfig(scheduledAction);
        } else if (scheduledAction.type === "METRONOME_CONFIG") {
          processMetronomeConfig(scheduledAction);
        }
      } else if (response.type === "SEARCH_RESPONSE") {
        const {
          setSearchResults,
          setIsSearching,
          setIsLoadingMoreResults,
          setHasMoreResults,
          isLoadingMoreResults,
          searchQuery,
        } = useGlobalStore.getState();

        // Drop stale / out-of-order responses. Search-as-you-type fires
        // overlapping requests; only apply the one whose echoed query matches
        // what's currently in the box (appends reuse the same query, so match).
        if (response.query === searchQuery) {
          const isAppending = isLoadingMoreResults;
          setSearchResults(response.response, isAppending);
          setIsSearching(false);
          setIsLoadingMoreResults(false);
          if (response.response.type === "success") {
            const { total, items, offset } = response.response.response.data.tracks;
            setHasMoreResults(offset + items.length < total);
          } else {
            setHasMoreResults(false);
          }
        }
      } else if (response.type === "STREAM_JOB_UPDATE") {
        console.log("Received stream job update:", response.activeJobCount);
        setActiveStreamJobs(response.activeJobCount);
      } else if (response.type === "DEMO_USER_COUNT") {
        if (useGlobalStore.getState().demoUserCount !== response.count) {
          useGlobalStore.setState({ demoUserCount: response.count });
        }
      } else if (response.type === "DEMO_AUDIO_READY_COUNT") {
        if (useGlobalStore.getState().demoAudioReadyCount !== response.count) {
          useGlobalStore.setState({ demoAudioReadyCount: response.count });
        }
      } else {
        console.log("Unknown response type:", response);
      }
    };

    return ws;
  };

  // Once room has been loaded and we have clientId, connect to the websocket
  useEffect(() => {
    // Only run this effect once after room is loaded and clientId is available
    if (isLoadingRoom || !roomId || !username || !clientId) return;

    // Don't create a new connection if we already have one
    if (socket) {
      return;
    }

    const ws = createConnection();

    // Handle bfcache restoration (iOS Safari) — WebSocket is killed on freeze
    // but the page is restored without re-running effects
    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        console.log("Page restored from bfcache, reconnecting WebSocket");
        createConnection();
      }
    };
    window.addEventListener("pageshow", handlePageShow);

    return () => {
      // Runs on unmount and dependency change
      console.log("Running cleanup for WebSocket connection");

      window.removeEventListener("pageshow", handlePageShow);

      // Clean up reconnection state
      cleanupReconnection();

      // Clear the onclose handler to prevent reconnection attempts - this is an intentional close
      ws.onclose = () => {
        console.log("Websocket closed by cleanup");
      };

      // Stop NTP heartbeat
      stopHeartbeat();
      ws.close();
    };
    // Not including socket in the dependency array because it will trigger the close when it's set.
    // Deliberately NOT including `username` either: an in-room rename (SET_USERNAME) updates
    // useRoomStore.username, and if that were a dependency this effect's cleanup would tear down
    // the live socket — killing the connection before the server's CLIENT_CHANGE broadcast arrives,
    // so the rename would never visually apply. username is only read when building the initial
    // join URL (the connect is gated by roomId/isLoadingRoom, which settle after username is set),
    // and the server persists renames across reconnects, so a live change must not reconnect.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoadingRoom, roomId, clientId]);

  return null; // This is a non-visual component
};
