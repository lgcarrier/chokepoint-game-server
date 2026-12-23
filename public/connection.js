// Entry point for the Node host, including the local invitation gateway.
export const createRoomUI=null;
export function createSocket() {
  const scheme=location.protocol==='https:'?'wss:':'ws:';
  return new WebSocket(scheme+'//'+location.host+'/socket');
}
