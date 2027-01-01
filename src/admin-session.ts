const COOKIE_NAME = "release_tracker_admin";
export const ADMIN_SESSION_TTL_SECONDS = 12 * 60 * 60;

function encode(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

// The browser receives only random bytes. The lookup key is never sent to it;
// changing the admin password makes all previously stored session keys unusable.
async function sessionKey(token: string, password: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return encode(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(token))));
}

function getToken(request: Request): string | null {
  const cookie = request.headers.get("Cookie")?.split(";").map((part) => part.trim())
    .find((part) => part.startsWith(`${COOKIE_NAME}=`))?.slice(COOKIE_NAME.length + 1);
  return cookie && /^[A-Za-z0-9_-]{43}$/.test(cookie) ? cookie : null;
}

export async function createAdminSession(db: D1Database, password: string): Promise<string> {
  const token = encode(crypto.getRandomValues(new Uint8Array(32)));
  const now = Math.floor(Date.now() / 1000);
  await db.batch([
    db.prepare("DELETE FROM admin_sessions WHERE expires_at <= ?").bind(now),
    db.prepare("INSERT INTO admin_sessions (token_key, expires_at) VALUES (?, ?)").bind(await sessionKey(token, password), now + ADMIN_SESSION_TTL_SECONDS),
  ]);
  return token;
}

export async function hasAdminSession(request: Request, env: { DB: D1Database; ADMIN_PASSWORD?: string }): Promise<boolean> {
  const token = getToken(request);
  if (!token || !env.ADMIN_PASSWORD) return false;
  const key = await sessionKey(token, env.ADMIN_PASSWORD);
  const row = await env.DB.prepare("SELECT token_key FROM admin_sessions WHERE token_key = ? AND expires_at > ?")
    .bind(key, Math.floor(Date.now() / 1000)).first<{ token_key: string }>();
  return row !== null;
}

export async function revokeAdminSession(request: Request, db: D1Database, password?: string): Promise<void> {
  const token = getToken(request);
  if (!token || !password) return;
  await db.prepare("DELETE FROM admin_sessions WHERE token_key = ?").bind(await sessionKey(token, password)).run();
}

export function setAdminSessionCookie(response: Response, value: string, maxAge = ADMIN_SESSION_TTL_SECONDS): Response {
  response.headers.set("Set-Cookie", `${COOKIE_NAME}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Strict`);
  response.headers.set("Cache-Control", "no-store");
  return response;
}
