import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";

import {
  computeSubnetBroadcastAddress,
  discoverLanPeers,
  getLanIpv4Interfaces,
  startLanDiscoveryResponder,
} from "./lanDiscovery.ts";

describe("lanDiscovery", () => {
  it("computes subnet broadcast addresses and ignores /32 masks", () => {
    assert.equal(computeSubnetBroadcastAddress("192.168.1.42", "255.255.255.0"), "192.168.1.255");
    assert.equal(computeSubnetBroadcastAddress("10.20.30.40", "255.255.0.0"), "10.20.255.255");
    assert.equal(computeSubnetBroadcastAddress("172.16.5.12", "255.255.240.0"), "172.16.15.255");
    assert.isNull(computeSubnetBroadcastAddress("192.168.1.42", "255.255.255.255"));
  });

  it("filters loopback, link-local, benchmarking, and Tailscale CGNAT interfaces", () => {
    const interfaces = getLanIpv4Interfaces({
      lo: [
        {
          address: "127.0.0.1",
          netmask: "255.0.0.0",
          family: "IPv4",
          mac: "00:00:00:00:00:00",
          internal: true,
          cidr: "127.0.0.1/8",
        },
      ],
      tailscale0: [
        {
          address: "100.80.1.5",
          netmask: "255.255.255.255",
          family: "IPv4",
          mac: "00:00:00:00:00:00",
          internal: false,
          cidr: "100.80.1.5/32",
        },
      ],
      apipa: [
        {
          address: "169.254.12.34",
          netmask: "255.255.0.0",
          family: "IPv4",
          mac: "00:00:00:00:00:00",
          internal: false,
          cidr: "169.254.12.34/16",
        },
      ],
      eth0: [
        {
          address: "192.168.1.50",
          netmask: "255.255.255.0",
          family: "IPv4",
          mac: "aa:bb:cc:dd:ee:ff",
          internal: false,
          cidr: "192.168.1.50/24",
        },
      ],
    });
    assert.deepEqual(interfaces, [
      {
        address: "192.168.1.50",
        netmask: "255.255.255.0",
        broadcastAddress: "192.168.1.255",
      },
    ]);
  });

  it.live("discovers a live UDP responder and respects self-exclusion", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make("sequential");
      const started = yield* startLanDiscoveryResponder({
        port: 0,
        bindAddress: "127.0.0.1",
        joinMulticast: false,
        getAnnouncement: () =>
          Effect.succeed({
            environmentId: "env-workstation-1",
            label: "Main Studio PC",
            hostname: "STUDIO-PC",
            port: 3773,
            os: "windows",
          }),
      }).pipe(Scope.provide(scope));

      assert.isNotNull(started);

      const found = yield* discoverLanPeers({
        port: started!.port,
        bindAddress: "127.0.0.1",
        targets: ["127.0.0.1"],
        allowLoopback: true,
        timeoutMs: 200,
      });

      assert.deepEqual(found, [
        {
          environmentId: "env-workstation-1",
          name: "Main Studio PC",
          hostname: "STUDIO-PC",
          ipv4: "127.0.0.1",
          port: 3773,
          os: "windows",
        },
      ]);

      const excluded = yield* discoverLanPeers({
        port: started!.port,
        bindAddress: "127.0.0.1",
        targets: ["127.0.0.1"],
        allowLoopback: true,
        excludeEnvironmentIds: new Set(["env-workstation-1"]),
        timeoutMs: 150,
      });

      assert.deepEqual(excluded, []);
      yield* Scope.close(scope, Exit.void);
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );
});
