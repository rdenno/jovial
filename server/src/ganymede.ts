export interface GanymedeConfig {
  url: string;
  apiKey: string;
  /** Request timeout in ms (default 15000). */
  timeoutMs?: number;
}

export type DeleteResult =
  | { ok: true }
  | { ok: false; kind: "not_found" }
  | { ok: false; kind: "auth_failed"; status: number }
  | { ok: false; kind: "error"; status: number | null; message: string };

/** Delete a VOD (and its files) in Ganymede v5. Needs an API key with scope vod:admin. Never throws. */
export async function deleteGanymedeVod(cfg: GanymedeConfig, id: string): Promise<DeleteResult> {
  const url = `${cfg.url.replace(/\/+$/, "")}/api/v1/vod/${encodeURIComponent(id)}?delete_files=true`;
  const timeoutMs = cfg.timeoutMs ?? 15_000;
  try {
    const res = await fetch(url, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${cfg.apiKey}` },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "manual",
    });
    // Drain the body so the connection is released.
    await res.arrayBuffer().catch(() => undefined);
    if (res.status >= 200 && res.status < 300) return { ok: true };
    if (res.status === 404) return { ok: false, kind: "not_found" };
    if (res.status === 401 || res.status === 403) return { ok: false, kind: "auth_failed", status: res.status };
    return { ok: false, kind: "error", status: res.status, message: `Ganymede answered HTTP ${res.status}` };
  } catch (e) {
    const name = (e as Error)?.name;
    if (name === "TimeoutError" || name === "AbortError") {
      return { ok: false, kind: "error", status: null, message: `Ganymede did not answer within ${Math.round(timeoutMs / 1000)} s` };
    }
    // Never echo error text verbatim: it could contain the URL. Use the error code only.
    const code = (e as { cause?: { code?: string } })?.cause?.code;
    return { ok: false, kind: "error", status: null, message: `Could not reach Ganymede${code ? ` (${code})` : ""}` };
  }
}
