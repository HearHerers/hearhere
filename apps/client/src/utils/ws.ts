import { ClientActionEnum, WSRequestType } from "@beatsync/shared";

const localPlayListeners = new Set<() => void>();

/** Notified whenever THIS client asks the server to start playback (an explicit
 *  user action), e.g. so a lock-screen mute on this device can be lifted. */
export const onLocalPlayRequest = (listener: () => void): (() => void) => {
  localPlayListeners.add(listener);
  return () => localPlayListeners.delete(listener);
};

export const sendWSRequest = ({ ws, request }: { ws: WebSocket; request: WSRequestType }) => {
  ws.send(JSON.stringify(request));
  if (request.type === ClientActionEnum.enum.PLAY || request.type === ClientActionEnum.enum.PLAY_ALL_CONTEXTS) {
    for (const listener of localPlayListeners) listener();
  }
};
