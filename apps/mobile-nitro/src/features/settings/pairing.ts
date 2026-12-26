import {
  normalizeRemoteUrlInput,
  readHostedPairingRequest,
  readPairingAppLink,
} from "@t3tools/shared/remote";
import { msg } from "gt-i18n";

import { m } from "../../i18n/messages.ts";

// apps/mobile's features/connection/pairing.ts.

export function buildPairingUrl(host: string, code: string): string {
  const h = host.trim();
  const c = code.trim();
  if (!h) return "";
  if (!c) return h;
  try {
    const url = new URL(normalizeRemoteUrlInput(h));
    // The code goes to the address shown, so a query cannot name another destination.
    url.search = "";
    url.hash = new URLSearchParams([["token", c]]).toString();
    return url.toString();
  } catch {
    return `${h}#token=${c}`;
  }
}

export function parsePairingUrl(url: string): { host: string; code: string } {
  const trimmed = url.trim();
  if (!trimmed) return { host: "", code: "" };
  try {
    const unwrapped = readPairingAppLink(trimmed) ?? trimmed;
    const parsed = new URL(normalizeRemoteUrlInput(unwrapped));
    const hosted = readHostedPairingRequest(parsed);
    if (hosted) return { host: hosted.host.replace(/\/$/, ""), code: hosted.token };
    const hashToken = new URLSearchParams(parsed.hash.slice(1)).get("token");
    const queryToken = parsed.searchParams.get("token");
    const code = hashToken || queryToken || "";
    parsed.hash = "";
    parsed.search = "";
    parsed.pathname = "/";
    return { host: parsed.toString().replace(/\/$/, ""), code };
  } catch {
    return { host: trimmed, code: "" };
  }
}

/** The pairing link in a scanned QR code: a mobile deep link's `pairingUrl`, or the text. */
export function extractPairingUrlFromQrPayload(payload: string): string {
  const trimmed = payload.trim();
  if (!trimmed) throw new Error(m(msg("Scanned QR code did not contain a pairing URL.")));
  return readPairingAppLink(trimmed) ?? trimmed;
}
