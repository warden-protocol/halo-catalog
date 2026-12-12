// Halo Catalog only speaks plain BitTorrent over TCP. WebRTC (browser peers) is disabled,
// so these constructors exist only to satisfy imports and fail loudly if ever used.
const unavailable = (name) =>
  class {
    constructor() {
      throw new Error(`${name} is not available in Halo Catalog (WebRTC peers are disabled)`);
    }
  };
export const RTCPeerConnection = unavailable("RTCPeerConnection");
export const RTCSessionDescription = unavailable("RTCSessionDescription");
export const RTCIceCandidate = unavailable("RTCIceCandidate");
export const RTCDataChannel = unavailable("RTCDataChannel");
export default { RTCPeerConnection, RTCSessionDescription, RTCIceCandidate, RTCDataChannel };
