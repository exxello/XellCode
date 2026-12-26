import type {
  DesktopDiscoveredLanPeer,
  DesktopDiscoveredTailscalePeer,
} from "@t3tools/contracts/ipc";
import { DEFAULT_REMOTE_SERVER_PORT } from "@t3tools/shared/remote";

export type DiscoveredNetworkMachineSource = "lan" | "tailscale";

export interface DiscoveredNetworkMachine {
  readonly key: string;
  readonly name: string;
  readonly source: DiscoveredNetworkMachineSource;
  readonly address: string;
  readonly os: string | null;
  readonly online: boolean;
  readonly environmentId: string | null;
}

function preferredLanPeerAddress(peer: DesktopDiscoveredLanPeer): string {
  return `http://${peer.ipv4}:${peer.port}`;
}

function preferredTailscalePeerAddress(peer: DesktopDiscoveredTailscalePeer): string {
  if (peer.ipv4 !== null) {
    return `http://${peer.ipv4}:${DEFAULT_REMOTE_SERVER_PORT}`;
  }
  return peer.dnsName !== null ? `https://${peer.dnsName}` : peer.name;
}

/**
 * Merges LAN-discovered XellCode hosts and Tailscale peers into a single list ordered by
 * reachability: active local-network hosts first, then online Tailscale peers, then offline peers.
 */
export function mergeDiscoveredNetworkMachines(input: {
  readonly lanPeers: ReadonlyArray<DesktopDiscoveredLanPeer>;
  readonly tailscalePeers: ReadonlyArray<DesktopDiscoveredTailscalePeer>;
}): ReadonlyArray<DiscoveredNetworkMachine> {
  const lanMachines: Array<DiscoveredNetworkMachine> = input.lanPeers.map((peer) => ({
    key: `lan:${peer.environmentId}:${peer.ipv4}:${peer.port}`,
    name: peer.name,
    source: "lan",
    address: preferredLanPeerAddress(peer),
    os: peer.os,
    online: true,
    environmentId: peer.environmentId,
  }));

  lanMachines.sort((left, right) => {
    const byName = left.name.toLowerCase().localeCompare(right.name.toLowerCase());
    return byName !== 0 ? byName : left.address.localeCompare(right.address);
  });

  const tailscaleMachines: Array<DiscoveredNetworkMachine> = input.tailscalePeers.map((peer) => ({
    key: `tailscale:${peer.id}`,
    name: peer.name,
    source: "tailscale",
    address: preferredTailscalePeerAddress(peer),
    os: peer.os,
    online: peer.online,
    environmentId: null,
  }));

  tailscaleMachines.sort((left, right) => {
    if (left.online !== right.online) return left.online ? -1 : 1;
    const byName = left.name.toLowerCase().localeCompare(right.name.toLowerCase());
    return byName !== 0 ? byName : left.key.localeCompare(right.key);
  });

  return [...lanMachines, ...tailscaleMachines];
}
