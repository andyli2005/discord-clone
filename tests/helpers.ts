import { app } from "../src/app.js";

let counter = Math.floor(Math.random() * 100000);
let ready = false;

async function ensureReady() {
  if (!ready) {
    await app.ready();
    ready = true;
  }
}

export async function createTestUser(name?: string, email?: string, password?: string) {
  await ensureReady();
  counter++;
  const n = name || `testuser${counter}`;
  const e = email || `test${counter}@test.com`;
  const p = password || "testpassword";

  const res = await app.inject({
    method: "POST",
    url: "/api/auth/sign-up/email",
    payload: { name: n, email: e, password: p, username: n },
  });

  const cookieStr = extractCookies(res);
  const body = JSON.parse(res.body);

  return { userId: body.user?.id, cookie: cookieStr, name: n, email: e, password: p };
}

function extractCookies(res: any): string {
  const raw = res.headers["set-cookie"];
  if (!raw) return "";
  const arr = Array.isArray(raw) ? raw : [raw];
  return arr.map((c: string) => c.split(";")[0]).join("; ");
}

export async function signIn(email: string, password: string) {
  await ensureReady();
  const res = await app.inject({
    method: "POST",
    url: "/api/auth/sign-in/email",
    payload: { email, password },
  });
  const cookieStr = extractCookies(res);
  return { cookie: cookieStr, body: JSON.parse(res.body) };
}

export async function authGet(url: string, cookie: string) {
  return app.inject({ method: "GET", url, headers: { cookie } });
}

export async function authPost(url: string, cookie: string, payload?: any) {
  return app.inject({ method: "POST", url, headers: { cookie }, payload });
}

export async function authPatch(url: string, cookie: string, payload?: any) {
  return app.inject({ method: "PATCH", url, headers: { cookie }, payload });
}

export async function authDelete(url: string, cookie: string) {
  return app.inject({ method: "DELETE", url, headers: { cookie } });
}

export { app };
