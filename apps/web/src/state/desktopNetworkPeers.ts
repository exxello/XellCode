import {
  mergeDiscoveredNetworkMachines,
  type DiscoveredNetworkMachine,
} from "@t3tools/client-runtime/discovered-network-peers";
import type {
  DesktopBridge,
  DesktopDiscoveredLanPeer,
  DesktopDiscoveredTailscalePeer,
} from "@t3tools/contracts/ipc";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";

type DesktopNetworkDiscoveryBridge = Pick<
  DesktopBridge,
  "discoverLanPeers" | "discoverTailscalePeers"
>;

function getDesktopNetworkDiscoveryBridge(): DesktopNetworkDiscoveryBridge | undefined {
  return typeof window === "undefined" ? undefined : window.desktopBridge;
}

function createDesktopNetworkPeersStateAtom(
  getBridge: () => DesktopNetworkDiscoveryBridge | undefined,
) {
  const discoverDesktopNetworkPeers = Effect.fn("discoverDesktopNetworkPeers")(function* () {
    const bridge = getBridge();
    if (!bridge) {
      return [] as ReadonlyArray<DiscoveredNetworkMachine>;
    }

    const [lanPeers, tailscalePeers] = yield* Effect.all(
      [
        bridge.discoverLanPeers
          ? Effect.tryPromise({
              try: (): Promise<ReadonlyArray<DesktopDiscoveredLanPeer>> =>
                bridge.discoverLanPeers!(),
              catch: () => null,
            }).pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<DesktopDiscoveredLanPeer>))
          : Effect.succeed([] as ReadonlyArray<DesktopDiscoveredLanPeer>),
        bridge.discoverTailscalePeers
          ? Effect.tryPromise({
              try: (): Promise<ReadonlyArray<DesktopDiscoveredTailscalePeer>> =>
                bridge.discoverTailscalePeers!(),
              catch: () => null,
            }).pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<DesktopDiscoveredTailscalePeer>))
          : Effect.succeed([] as ReadonlyArray<DesktopDiscoveredTailscalePeer>),
      ],
      { concurrency: "unbounded" },
    );

    return mergeDiscoveredNetworkMachines({ lanPeers, tailscalePeers });
  });

  return Atom.make(discoverDesktopNetworkPeers()).pipe(
    Atom.swr({ staleTime: 30_000, revalidateOnMount: true }),
    Atom.keepAlive,
    Atom.withLabel("desktop:network-peers"),
  );
}

export const desktopNetworkPeersStateAtom = createDesktopNetworkPeersStateAtom(
  getDesktopNetworkDiscoveryBridge,
);
