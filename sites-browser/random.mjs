// Minimal subset used by src/{room,private,latency}.mjs. This worker requires
// a secure origin. Never substitute Math.random for credentials.
export const randomUUID=()=>crypto.randomUUID();
export function randomBytes(length) {
  const bytes=crypto.getRandomValues(new Uint8Array(length));
  return {toString(encoding) {
    if (encoding!=='base64url') throw TypeError('Expected base64url');
    return btoa(String.fromCharCode(...bytes)).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
  }};
}
