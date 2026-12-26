import { describe, expect, it } from "vite-plus/test";

import { buildPairingAppLink, readPairingAppLink, resolveRemotePairingTarget } from "./remote.ts";

describe("remote", () => {
  it("derives backend urls and token from a pairing url", () => {
    expect(
      resolveRemotePairingTarget({
        pairingUrl: "https://remote.example.com/pair#token=pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://remote.example.com/",
      wsBaseUrl: "wss://remote.example.com/",
    });
  });

  it("accepts pairing urls that still use a query token", () => {
    expect(
      resolveRemotePairingTarget({
        pairingUrl: "https://remote.example.com/pair?token=pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://remote.example.com/",
      wsBaseUrl: "wss://remote.example.com/",
    });
  });

  it("derives backend urls from hosted app pairing links", () => {
    expect(
      resolveRemotePairingTarget({
        pairingUrl:
          "https://app.t3.codes/pair?host=https%3A%2F%2Fdesktop.tailnet.ts.net%3A44342%2F#token=pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://desktop.tailnet.ts.net:44342/",
      wsBaseUrl: "wss://desktop.tailnet.ts.net:44342/",
    });
  });

  it("derives backend urls from a host and pairing code", () => {
    expect(
      resolveRemotePairingTarget({
        host: "https://remote.example.com",
        pairingCode: "pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://remote.example.com/",
      wsBaseUrl: "wss://remote.example.com/",
    });
  });

  it("preserves host ports when normalizing a bare host input", () => {
    expect(
      resolveRemotePairingTarget({
        host: "myserver.com:3000",
        pairingCode: "pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://myserver.com:3000/",
      wsBaseUrl: "wss://myserver.com:3000/",
    });
  });

  it("defaults schemeless IP and localhost hosts to HTTP and port 3773 when bare", () => {
    expect(
      resolveRemotePairingTarget({
        host: "100.80.1.5",
        pairingCode: "pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "http://100.80.1.5:3773/",
      wsBaseUrl: "ws://100.80.1.5:3773/",
    });

    expect(
      resolveRemotePairingTarget({
        host: "192.168.1.50:4000",
        pairingCode: "pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "http://192.168.1.50:4000/",
      wsBaseUrl: "ws://192.168.1.50:4000/",
    });

    expect(
      resolveRemotePairingTarget({
        host: "192.168.1.50:80",
        pairingCode: "pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "http://192.168.1.50/",
      wsBaseUrl: "ws://192.168.1.50/",
    });

    expect(
      resolveRemotePairingTarget({
        host: "localhost",
        pairingCode: "pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "http://localhost:3773/",
      wsBaseUrl: "ws://localhost:3773/",
    });

    expect(
      resolveRemotePairingTarget({
        host: "fd7a:115c:a1e0::1",
        pairingCode: "pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "http://[fd7a:115c:a1e0::1]:3773/",
      wsBaseUrl: "ws://[fd7a:115c:a1e0::1]:3773/",
    });

    expect(
      resolveRemotePairingTarget({
        host: "desktop.tailnet.ts.net",
        pairingCode: "pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://desktop.tailnet.ts.net/",
      wsBaseUrl: "wss://desktop.tailnet.ts.net/",
    });
  });

  it("round-trips pairing urls through app links on every channel scheme", () => {
    const pairingUrl = "https://vps.example.com/pair#token=ABC123";
    const appLink = buildPairingAppLink(pairingUrl);
    expect(appLink.startsWith("xellcode://pair?")).toBe(true);
    expect(readPairingAppLink(appLink)).toBe(pairingUrl);
    expect(readPairingAppLink(appLink.replace("xellcode:", "xellcode-dev:"))).toBe(pairingUrl);
    expect(readPairingAppLink(appLink.replace("xellcode:", "t3code:"))).toBe(pairingUrl);
    expect(readPairingAppLink(appLink.replace("xellcode:", "t3code-dev:"))).toBe(pairingUrl);
    expect(readPairingAppLink(appLink.replace("xellcode:", "t3nitro:"))).toBe(pairingUrl);
    expect(readPairingAppLink("xellcode://pair")).toBeNull();
    expect(readPairingAppLink(appLink.replace("//pair?", "//pair/other?"))).toBeNull();
    expect(
      readPairingAppLink(`xellcode://threads?pairingUrl=${encodeURIComponent(pairingUrl)}`),
    ).toBeNull();
    expect(
      readPairingAppLink(`https://pair?pairingUrl=${encodeURIComponent(pairingUrl)}`),
    ).toBeNull();
  });
});
