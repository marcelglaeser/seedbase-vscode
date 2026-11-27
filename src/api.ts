function authHeader(token: string): Record<string, string> {
  return token.startsWith("dr_sk_")
    ? { Authorization: `Bearer ${token}` }
    : { Authorization: `Token ${token}` };
}

function errorFromBody(status: number, text: string): string {
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const detail = (parsed as Record<string, unknown>).detail;
    if (detail) {
      const upgrade = (parsed as Record<string, unknown>).upgrade === true;
      if (upgrade) {
        return `${String(detail)} Upgrade to Pro to unlock this export format: seedbase.dev/pricing`;
      }
      if (status === 403 && /limit/i.test(String(detail))) {
        return `${String(detail)} Pro raises this limit: seedbase.dev/pricing`;
      }
      return String(detail);
    }
    const obj = parsed as Record<string, unknown>;
    const keys = Object.keys(obj);
    if (keys.length) {
      const lines: string[] = [];
      for (const key of keys) {
        const value = obj[key];
        if (Array.isArray(value)) {
          for (const msg of value) {
            lines.push(`${key}: ${String(msg)}`);
          }
        } else if (typeof value === "string") {
          lines.push(`${key}: ${value}`);
        }
      }
      if (lines.length) {
        return lines.join("\n");
      }
      return `Request failed (${status}): ${JSON.stringify(parsed).slice(0, 300)}`;
    }
  }
  const snippet = (text || "").trim().slice(0, 300);
  return snippet ? `Request failed (${status}): ${snippet}` : `Request failed (${status})`;
}

async function doFetch(
  token: string,
  base: string,
  path: string,
  init: RequestInit = {},
): Promise<any> {
  const rel = path.startsWith("/") ? path : `/${path}`;
  const url = `${base}${rel}`;
  const headers: Record<string, string> = {
    ...authHeader(token),
    Accept: "application/json",
    ...((init.headers as Record<string, string>) || {}),
  };
  if (init.body !== undefined && init.body !== null && !headers["Content-Type"]) {
    headers["Content-Type"] = "application/json";
  }

  let resp: Response;
  try {
    resp = await fetch(url, { ...init, headers });
  } catch (exc) {
    throw new Error(`Network error: ${exc instanceof Error ? exc.message : String(exc)}`);
  }

  let text = "";
  try {
    text = await resp.text();
  } catch {
    text = "";
  }

  if (!resp.ok) {
    throw new Error(errorFromBody(resp.status, text));
  }

  if (!text.trim()) {
    return {};
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Unexpected non-JSON response from ${url}`);
  }
}

export function apiFetch(
  token: string,
  apiUrl: string,
  path: string,
  init?: RequestInit,
): Promise<any> {
  return doFetch(token, apiUrl, path, init);
}

export function webFetch(
  token: string,
  webBaseUrl: string,
  path: string,
  init?: RequestInit,
): Promise<any> {
  return doFetch(token, webBaseUrl, path, init);
}
