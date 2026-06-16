export class AuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthError";
  }
}

export interface InitiateResult {
  code: string;
  browserUrl: string;
  pollUrl: string;
}

export interface PollOptions {
  fetchImpl?: typeof fetch;
  intervalMs?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

type FetchLike = typeof fetch;

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

export function normalizeApiUrl(raw: string): string {
  const trimmed = String(raw || "").trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new AuthError(`Invalid API URL '${raw}'.`);
  }
  if (parsed.protocol === "https:") {
    return trimmed;
  }
  if (parsed.protocol === "http:" && LOCAL_HOSTS.has(parsed.hostname.toLowerCase())) {
    return trimmed;
  }
  throw new AuthError(
    `Insecure API URL '${raw}' — only https:// is allowed (http:// only for localhost).`,
  );
}

async function readJson(resp: Response, url: string): Promise<Record<string, unknown>> {
  let text = "";
  try {
    text = await resp.text();
  } catch {
    text = "";
  }
  try {
    const data = JSON.parse(text);
    if (data !== null && typeof data === "object" && !Array.isArray(data)) {
      return data as Record<string, unknown>;
    }
  } catch {
    /* fall through */
  }
  throw new AuthError(`Unexpected non-JSON response from ${url}`);
}

export async function initiateLogin(
  apiUrl: string,
  fetchImpl: FetchLike = fetch,
): Promise<InitiateResult> {
  const base = normalizeApiUrl(apiUrl);
  const url = `${base}/cli/auth/initiate/`;
  let resp: Response;
  try {
    resp = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ client: "vscode" }),
    });
  } catch (exc) {
    throw new AuthError(`Network error: ${exc instanceof Error ? exc.message : exc}`);
  }
  if (!resp.ok) {
    throw new AuthError(`Login initiation failed (${resp.status})`);
  }
  const data = await readJson(resp, url);
  const code = data.code ? String(data.code) : "";
  const browserUrl = data.browser_url ? String(data.browser_url) : "";
  const pollUrl = data.poll_url ? String(data.poll_url) : "";
  if (!code || !pollUrl) {
    throw new AuthError("Unexpected login response from server");
  }
  return { code, browserUrl, pollUrl };
}

export function resolvePollUrl(apiUrl: string, pollUrl: string): string {
  const base = normalizeApiUrl(apiUrl);
  let path = String(pollUrl);
  if (path.startsWith(base)) {
    path = path.slice(base.length);
  } else if (/^https?:\/\//i.test(path)) {
    const parsed = new URL(path);
    path = parsed.pathname + parsed.search;
  }
  if (path.startsWith("/api/v1/")) {
    path = path.slice("/api/v1".length);
  }
  if (!path.startsWith("/")) {
    path = `/${path}`;
  }
  return `${base}${path}`;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(done, ms);
    function done() {
      signal?.removeEventListener("abort", done);
      clearTimeout(timer);
      resolve();
    }
    signal?.addEventListener("abort", done);
  });
}

export async function pollForToken(pollUrl: string, options: PollOptions = {}): Promise<string> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const intervalMs = options.intervalMs ?? 2000;
  const timeoutMs = options.timeoutMs ?? 300_000;
  const signal = options.signal;
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    if (signal?.aborted) {
      throw new AuthError("Login cancelled");
    }
    let resp: Response;
    try {
      resp = await fetchImpl(pollUrl, { headers: { Accept: "application/json" } });
    } catch (exc) {
      throw new AuthError(`Network error: ${exc instanceof Error ? exc.message : exc}`);
    }
    if (resp.status === 404 || resp.status === 410) {
      throw new AuthError("Authorization code expired");
    }
    if (!resp.ok) {
      throw new AuthError(`Authorization polling failed (${resp.status})`);
    }
    const data = await readJson(resp, pollUrl);
    const status = String(data.status || "");
    if (status === "authorized") {
      const token = data.token ? String(data.token) : "";
      if (!token) {
        throw new AuthError("Authorization finished but token missing");
      }
      return token;
    }
    if (status === "expired") {
      throw new AuthError("Authorization code expired");
    }
    if (Date.now() + intervalMs > deadline) {
      throw new AuthError("Authorization timed out");
    }
    await sleep(intervalMs, signal);
  }
}
