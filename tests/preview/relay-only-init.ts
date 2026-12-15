/**
 * Force every RTCPeerConnection this page creates onto a TURN relay.
 *
 * Two Chromium contexts on one machine otherwise pick host ICE candidates
 * and never touch the preview's real TURN server. The wrapper runs before
 * the app constructs peers. The preview build does not set
 * NEXT_PUBLIC_WB_E2E_SCENE_HOOK, so this cannot go through the local e2e bridge.
 */
export const RELAY_ONLY_INIT_SCRIPT = `
(() => {
  const Original = window.RTCPeerConnection;
  if (!Original || window.__TN_PREVIEW_RELAY_WRAPPED__) return;
  const peers = [];
  function RelayOnlyPeerConnection(config, constraints) {
    const next = Object.assign({}, config || {});
    next.iceTransportPolicy = "relay";
    const pc = constraints === undefined ? new Original(next) : new Original(next, constraints);
    peers.push(pc);
    return pc;
  }
  RelayOnlyPeerConnection.prototype = Original.prototype;
  Object.setPrototypeOf(RelayOnlyPeerConnection, Original);
  for (const key of Object.getOwnPropertyNames(Original)) {
    if (key === "prototype" || key === "length" || key === "name") continue;
    const desc = Object.getOwnPropertyDescriptor(Original, key);
    if (!desc) continue;
    try {
      Object.defineProperty(RelayOnlyPeerConnection, key, desc);
    } catch (err) {
      /* A non-configurable static is left on the original constructor. */
    }
  }
  window.RTCPeerConnection = RelayOnlyPeerConnection;
  window.__TN_PREVIEW_RELAY_PEERS__ = peers;
  window.__TN_PREVIEW_RELAY_WRAPPED__ = true;
})();
`;
