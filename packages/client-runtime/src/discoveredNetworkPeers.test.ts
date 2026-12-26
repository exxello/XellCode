import { describe, expect, it } from "vite-plus/test";

import { mergeDiscoveredNetworkMachines } from "./discoveredNetworkPeers.ts";

describe("mergeDiscoveredNetworkMachines", () => {
  it("places local-network XellCode hosts first, then online Tailscale peers, then offline peers", () => {
    const machines = mergeDiscoveredNetworkMachines({
      lanPeers: [
        {
          environmentId: "env-studio",
          name: "Studio PC",
          hostname: "STUDIO-PC",
          ipv4: "192.168.1.50",
          port: 3773,
          os: "windows",
        },
        {
          environmentId: "env-build",
          name: "Build Box",
          hostname: "build-box",
          ipv4: "192.168.1.62",
          port: 4000,
          os: "linux",
        },
      ],
      tailscalePeers: [
        {
          id: "n2",
          name: "offline-laptop",
          dnsName: "offline-laptop.tailnet.ts.net",
          ipv4: "100.80.1.9",
          os: "macOS",
          online: false,
        },
        {
          id: "n1",
          name: "studio-pc",
          dnsName: "studio-pc.tailnet.ts.net",
          ipv4: "100.80.1.5",
          os: "windows",
          online: true,
        },
        {
          id: "n3",
          name: "dns-only",
          dnsName: "dns-only.tailnet.ts.net",
          ipv4: null,
          os: "linux",
          online: true,
        },
      ],
    });

    expect(
      machines.map((m) => ({
        name: m.name,
        source: m.source,
        address: m.address,
        online: m.online,
      })),
    ).toEqual([
      { name: "Build Box", source: "lan", address: "http://192.168.1.62:4000", online: true },
      { name: "Studio PC", source: "lan", address: "http://192.168.1.50:3773", online: true },
      {
        name: "dns-only",
        source: "tailscale",
        address: "https://dns-only.tailnet.ts.net",
        online: true,
      },
      { name: "studio-pc", source: "tailscale", address: "http://100.80.1.5:3773", online: true },
      {
        name: "offline-laptop",
        source: "tailscale",
        address: "http://100.80.1.9:3773",
        online: false,
      },
    ]);
  });
});
