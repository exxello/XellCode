import type { DesktopBridge, DesktopDiscoveredTailscalePeer } from "@t3tools/contracts/ipc";
import { DEFAULT_REMOTE_SERVER_PORT } from "@t3tools/shared/remote";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";

type DesktopTailscaleDiscoveryBridge = Pick<DesktopBridge, "discoverTailscalePeers">;

export function preferredTailscalePeerAddress(peer: DesktopDiscoveredTailscalePeer): string {
  if (peer.ipv4 !== null) {
    return `http://${peer.ipv4}:${DEFAULT_REMOTE_SERVER_PORT}`;
  }
  return peer.dnsName !== null ? `https://${peer.dnsName}` : peer.name;
}

function getDesktopTailscaleDiscoveryBridge(): DesktopTailscaleDiscoveryBridge | undefined {
  return typeof window === "undefined" ? undefined : window.desktopBridge;
}

function createDesktopTailscalePeersStateAtom(
  getBridge: () => DesktopTailscaleDiscoveryBridge | undefined,
) {
  const discoverDesktopTailscalePeers = Effect.fn("discoverDesktopTailscalePeers")(function* () {
    const discover = getBridge()?.discoverTailscalePeers;
    if (!discover) {
      return [] as ReadonlyArray<DesktopDiscoveredTailscalePeer>;
    }
    return yield* Effect.tryPromise({
      try: (): Promise<ReadonlyArray<DesktopDiscoveredTailscalePeer>> => discover(),
      catch: () => null,
    }).pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<DesktopDiscoveredTailscalePeer>));
  });

  return Atom.make(discoverDesktopTailscalePeers()).pipe(
    Atom.swr({ staleTime: 30_000, revalidateOnMount: true }),
    Atom.keepAlive,
    Atom.withLabel("desktop:tailscale-peers"),
  );
}

export const desktopTailscalePeersStateAtom = createDesktopTailscalePeersStateAtom(
  getDesktopTailscaleDiscoveryBridge,
);
