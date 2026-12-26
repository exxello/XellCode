import * as NodeDgram from "node:dgram";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";

import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import { isBenchmarkingAddressHost, isSharedAddressSpaceHost } from "./hostClassification.ts";

const LAN_DISCOVERY_MULTICAST_GROUP = "239.255.42.99";
const LAN_DISCOVERY_PORT = 37740;
const LAN_DISCOVERY_PROTOCOL_VERSION = 1;
const DEFAULT_LAN_DISCOVERY_TIMEOUT_MS = 1200;

const MAX_PROBE_PACKET_BYTES = 1024;
const MAX_ANNOUNCE_PACKET_BYTES = 2048;

const LanDiscoveryProbeSchema = Schema.Struct({
  type: Schema.Literal("xellcode-discover"),
  v: Schema.Literal(LAN_DISCOVERY_PROTOCOL_VERSION),
  nonce: Schema.String,
});

const LanDiscoveryAnnounceSchema = Schema.Struct({
  type: Schema.Literal("xellcode-announce"),
  v: Schema.Literal(LAN_DISCOVERY_PROTOCOL_VERSION),
  nonce: Schema.String,
  environmentId: Schema.String,
  label: Schema.String,
  hostname: Schema.String,
  port: Schema.Number,
  os: Schema.NullOr(Schema.String),
});

const LanDiscoveryProbeJson = Schema.fromJsonString(LanDiscoveryProbeSchema);
const LanDiscoveryAnnounceJson = Schema.fromJsonString(LanDiscoveryAnnounceSchema);

const decodeProbeOption = Schema.decodeUnknownOption(LanDiscoveryProbeJson);
const encodeProbeSync = Schema.encodeSync(LanDiscoveryProbeJson);
const decodeAnnounceOption = Schema.decodeUnknownOption(LanDiscoveryAnnounceJson);
const encodeAnnounceSync = Schema.encodeSync(LanDiscoveryAnnounceJson);

export interface LanDiscoveryAnnouncement {
  readonly environmentId: string;
  readonly label: string;
  readonly hostname: string;
  readonly port: number;
  readonly os: string | null;
}

export interface LanDiscoveredPeer {
  readonly environmentId: string;
  readonly name: string;
  readonly hostname: string;
  readonly ipv4: string;
  readonly port: number;
  readonly os: string | null;
}

export interface LanIpv4Interface {
  readonly address: string;
  readonly netmask: string;
  readonly broadcastAddress: string | null;
}

export interface StartLanDiscoveryResponderOptions {
  readonly getAnnouncement: () => Effect.Effect<LanDiscoveryAnnouncement | null>;
  readonly port?: number;
  readonly multicastGroup?: string;
  readonly bindAddress?: string;
  readonly joinMulticast?: boolean;
}

export interface StartedLanDiscoveryResponder {
  readonly port: number;
}

export interface DiscoverLanPeersOptions {
  readonly timeoutMs?: number;
  readonly excludeEnvironmentIds?: ReadonlySet<string>;
  readonly port?: number;
  readonly multicastGroup?: string;
  readonly targets?: ReadonlyArray<string>;
  readonly bindAddress?: string;
  readonly allowLoopback?: boolean;
}

function parseIpv4Octets(value: string): readonly [number, number, number, number] | null {
  const parts = value.split(".");
  if (parts.length !== 4) return null;
  const octets = parts.map((part) => (/^\d{1,3}$/u.test(part) ? Number(part) : Number.NaN));
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return null;
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

export function computeSubnetBroadcastAddress(address: string, netmask: string): string | null {
  const addr = parseIpv4Octets(address);
  const mask = parseIpv4Octets(netmask);
  if (addr === null || mask === null) return null;
  // A /32 point-to-point interface has no subnet broadcast address.
  if (mask.every((octet) => octet === 255)) return null;
  return [
    (addr[0] | (~mask[0] & 0xff)) & 0xff,
    (addr[1] | (~mask[1] & 0xff)) & 0xff,
    (addr[2] | (~mask[2] & 0xff)) & 0xff,
    (addr[3] | (~mask[3] & 0xff)) & 0xff,
  ].join(".");
}

export function getLanIpv4Interfaces(
  interfaces: ReturnType<typeof NodeOS.networkInterfaces> = NodeOS.networkInterfaces(),
): ReadonlyArray<LanIpv4Interface> {
  const results: Array<LanIpv4Interface> = [];
  const seen = new Set<string>();
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.internal || entry.family !== "IPv4" || !NodeNet.isIPv4(entry.address)) continue;
      if (
        entry.address.startsWith("127.") ||
        entry.address.startsWith("169.254.") ||
        isBenchmarkingAddressHost(entry.address) ||
        isSharedAddressSpaceHost(entry.address)
      ) {
        continue;
      }
      if (seen.has(entry.address)) continue;
      seen.add(entry.address);
      results.push({
        address: entry.address,
        netmask: entry.netmask,
        broadcastAddress: computeSubnetBroadcastAddress(entry.address, entry.netmask),
      });
    }
  }
  return results;
}

function closeSocketSafely(socket: NodeDgram.Socket): void {
  try {
    socket.close();
  } catch {}
}

function joinMulticastOnLanInterfaces(socket: NodeDgram.Socket, multicastGroup: string): void {
  let joinedAny = false;
  for (const iface of getLanIpv4Interfaces()) {
    try {
      socket.addMembership(multicastGroup, iface.address);
      joinedAny = true;
    } catch {}
  }
  if (!joinedAny) {
    try {
      socket.addMembership(multicastGroup);
    } catch {}
  }
}

function configureScannerSocket(socket: NodeDgram.Socket): void {
  socket.unref();
  try {
    socket.setBroadcast(true);
  } catch {}
  try {
    socket.setMulticastTTL(1);
  } catch {}
}

function bindSocket(
  socket: NodeDgram.Socket,
  options: { readonly port: number; readonly address?: string },
): Effect.Effect<number, Error> {
  return Effect.callback<number, Error>((resume) => {
    let settled = false;
    const onError = (cause: Error) => {
      if (settled) return;
      settled = true;
      resume(Effect.fail(cause));
    };
    const onListening = () => {
      if (settled) return;
      settled = true;
      socket.off("error", onError);
      const bound = socket.address();
      resume(Effect.succeed(bound.port));
    };
    socket.once("error", onError);
    socket.once("listening", onListening);
    socket.bind(options);
  });
}

function sendUdpDatagram(socket: NodeDgram.Socket, payload: Buffer, port: number, address: string) {
  try {
    socket.send(payload, port, address, () => {});
  } catch {}
}

function isValidPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65_535;
}

/**
 * Starts a UDP multicast/broadcast discovery responder tied to the current Scope.
 * Fails soft (returns `null`) if the socket cannot bind so server startup is never blocked.
 */
export const startLanDiscoveryResponder = Effect.fn("lanDiscovery.startResponder")(function* (
  options: StartLanDiscoveryResponderOptions,
): Effect.fn.Return<StartedLanDiscoveryResponder | null, never, Scope.Scope> {
  const port = options.port ?? LAN_DISCOVERY_PORT;
  const multicastGroup = options.multicastGroup ?? LAN_DISCOVERY_MULTICAST_GROUP;
  const joinMulticast = options.joinMulticast ?? true;
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());

  const acquired = yield* Effect.acquireRelease(
    Effect.gen(function* () {
      const socket = NodeDgram.createSocket({ type: "udp4", reuseAddr: true });
      socket.on("error", () => {});
      const boundPort = yield* bindSocket(socket, {
        port,
        ...(options.bindAddress !== undefined ? { address: options.bindAddress } : {}),
      }).pipe(
        Effect.catch((cause) =>
          Effect.sync(() => {
            closeSocketSafely(socket);
          }).pipe(
            Effect.andThen(
              Effect.logDebug("LAN discovery responder could not bind UDP port", {
                port,
                cause: cause.message,
              }),
            ),
            Effect.as(null),
          ),
        ),
      );
      if (boundPort === null) {
        return null;
      }

      socket.unref();
      if (joinMulticast) {
        joinMulticastOnLanInterfaces(socket, multicastGroup);
      }

      socket.on("message", (msg, rinfo) => {
        if (msg.byteLength === 0 || msg.byteLength > MAX_PROBE_PACKET_BYTES) return;
        const probe = decodeProbeOption(msg.toString("utf8"));
        if (Option.isNone(probe)) return;
        const nonce = probe.value.nonce.trim();
        if (nonce.length === 0 || nonce.length > 64) return;

        void runPromise(options.getAnnouncement())
          .then((announcement) => {
            if (announcement === null || !isValidPort(announcement.port)) return;
            const reply = Buffer.from(
              encodeAnnounceSync({
                type: "xellcode-announce",
                v: LAN_DISCOVERY_PROTOCOL_VERSION,
                nonce,
                environmentId: announcement.environmentId,
                label: announcement.label,
                hostname: announcement.hostname,
                port: announcement.port,
                os: announcement.os,
              }),
              "utf8",
            );
            sendUdpDatagram(socket, reply, rinfo.port, rinfo.address);
          })
          .catch(() => {});
      });

      return { socket, port: boundPort };
    }),
    (resource) =>
      Effect.sync(() => {
        if (resource !== null) closeSocketSafely(resource.socket);
      }),
  );

  return acquired === null ? null : { port: acquired.port };
});

/**
 * Probes the local network via UDP multicast and subnet broadcast for remote-reachable XellCode hosts.
 */
export const discoverLanPeers = Effect.fn("lanDiscovery.discoverPeers")(function* (
  options: DiscoverLanPeersOptions = {},
): Effect.fn.Return<ReadonlyArray<LanDiscoveredPeer>, never, SecureRandom.SecureRandom> {
  const timeoutMs = Math.max(100, options.timeoutMs ?? DEFAULT_LAN_DISCOVERY_TIMEOUT_MS);
  const targetPort = options.port ?? LAN_DISCOVERY_PORT;
  const multicastGroup = options.multicastGroup ?? LAN_DISCOVERY_MULTICAST_GROUP;
  const excludeIds = options.excludeEnvironmentIds;
  const allowLoopback = options.allowLoopback === true;
  const random = yield* SecureRandom.SecureRandom;

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const socket = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const udp = NodeDgram.createSocket({ type: "udp4" });
          udp.on("error", () => {});
          return udp;
        }),
        (udp) => Effect.sync(() => closeSocketSafely(udp)),
      );

      const bound = yield* bindSocket(socket, {
        port: 0,
        ...(options.bindAddress !== undefined ? { address: options.bindAddress } : {}),
      }).pipe(Effect.orElseSucceed(() => null));
      if (bound === null) {
        return [] as ReadonlyArray<LanDiscoveredPeer>;
      }

      configureScannerSocket(socket);

      const nonce = (yield* random.uuidV4()).replaceAll("-", "").slice(0, 16);
      const probePayload = Buffer.from(
        encodeProbeSync({
          type: "xellcode-discover",
          v: LAN_DISCOVERY_PROTOCOL_VERSION,
          nonce,
        }),
        "utf8",
      );

      const discoveredByEnvId = new Map<string, LanDiscoveredPeer>();
      socket.on("message", (msg, rinfo) => {
        if (msg.byteLength === 0 || msg.byteLength > MAX_ANNOUNCE_PACKET_BYTES) return;
        if (!NodeNet.isIPv4(rinfo.address)) return;
        if (!allowLoopback && rinfo.address.startsWith("127.")) return;

        const decoded = decodeAnnounceOption(msg.toString("utf8"));
        if (Option.isNone(decoded)) return;
        const announce = decoded.value;
        if (announce.nonce !== nonce) return;
        const environmentId = announce.environmentId.trim();
        if (environmentId.length === 0 || excludeIds?.has(environmentId)) return;
        if (!isValidPort(announce.port)) return;

        const hostname = announce.hostname.trim() || rinfo.address;
        const name = announce.label.trim() || hostname;
        const os = announce.os?.trim() || null;
        const existing = discoveredByEnvId.get(environmentId);
        // Prefer a true LAN address if a machine also answered over CGNAT/Tailscale space.
        if (
          existing !== undefined &&
          !isSharedAddressSpaceHost(existing.ipv4) &&
          isSharedAddressSpaceHost(rinfo.address)
        ) {
          return;
        }
        discoveredByEnvId.set(environmentId, {
          environmentId,
          name,
          hostname,
          ipv4: rinfo.address,
          port: announce.port,
          os,
        });
      });

      const sendBurst = () => {
        if (options.targets !== undefined) {
          for (const target of options.targets) {
            sendUdpDatagram(socket, probePayload, targetPort, target);
          }
          return;
        }

        const interfaces = getLanIpv4Interfaces();
        let sentMulticast = false;
        const broadcastTargets = new Set<string>(["255.255.255.255"]);
        for (const iface of interfaces) {
          if (iface.broadcastAddress !== null) {
            broadcastTargets.add(iface.broadcastAddress);
          }
          try {
            socket.setMulticastInterface(iface.address);
            sendUdpDatagram(socket, probePayload, targetPort, multicastGroup);
            sentMulticast = true;
          } catch {}
        }
        if (!sentMulticast) {
          sendUdpDatagram(socket, probePayload, targetPort, multicastGroup);
        }
        for (const broadcastAddress of broadcastTargets) {
          sendUdpDatagram(socket, probePayload, targetPort, broadcastAddress);
        }
      };

      sendBurst();
      const secondBurstDelayMs = Math.min(250, Math.floor(timeoutMs / 3));
      yield* Effect.sleep(Duration.millis(secondBurstDelayMs));
      sendBurst();
      yield* Effect.sleep(Duration.millis(Math.max(0, timeoutMs - secondBurstDelayMs)));

      const peers = [...discoveredByEnvId.values()];
      peers.sort((left, right) => {
        const byName = left.name.toLowerCase().localeCompare(right.name.toLowerCase());
        if (byName !== 0) return byName;
        const byIp = left.ipv4.localeCompare(right.ipv4);
        return byIp !== 0 ? byIp : left.environmentId.localeCompare(right.environmentId);
      });
      return peers;
    }),
  );
});
