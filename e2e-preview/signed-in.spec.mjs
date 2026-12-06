/* global process, indexedDB, localStorage, sessionStorage, Buffer */
// Signed-in UI gate on the deployed Vercel preview (real Firebase, real login
// form). Ride.me has no API routes and no protected pages: signed-in-only
// content lives on "/" (profile menu, My Tracks) and the protected backend is
// Firestore (owner-only rules), which is checked over its REST API with and
// without the session's ID token.
//
// Test titles start with the check kind ("[signed-in]" or "[blocked]");
// count-reporter.mjs counts passed checks per kind for the commit status.
// Never skips: missing secrets, any 5xx or any failed check fails the run.
// Secret values are never logged: comparisons against them happen in code.
import { test, expect } from "@playwright/test";

const base = (process.env.PREVIEW_URL || "").replace(/\/$/, "");
const email = process.env.E2E_EMAIL || "";
const password = process.env.E2E_PASSWORD || "";
const OTHER_UID = "preview-smoke-not-this-user";

test.describe.configure({ mode: "serial" });

const serverErrors = [];
let context;
let page;
let session; // { uid, email, projectId, idToken, displayName, profileLabel } of the signed-in test user

function trackServerErrors(ctx) {
  ctx.on("response", (res) => {
    if (res.status() >= 500) {
      const u = new URL(res.url());
      serverErrors.push(`${res.status()} ${u.origin}${u.pathname}`);
    }
  });
}

// Firebase JS SDK persisted user (IndexedDB or web storage), or null.
async function persistedUser(p) {
  return p.evaluate(() => new Promise((resolve) => {
    for (const store of [localStorage, sessionStorage])
      for (let i = 0; i < store.length; i++) {
        const key = store.key(i);
        if (key?.startsWith("firebase:authUser:")) return resolve(JSON.parse(store.getItem(key)));
      }
    const req = indexedDB.open("firebaseLocalStorageDb");
    req.onerror = () => resolve(null);
    req.onsuccess = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("firebaseLocalStorage")) return resolve(null);
      const all = db.transaction("firebaseLocalStorage", "readonly").objectStore("firebaseLocalStorage").getAll();
      all.onsuccess = () => resolve(all.result.find((x) => String(x?.fbase_key || "").startsWith("firebase:authUser:"))?.value ?? null);
      all.onerror = () => resolve(null);
    };
  })).catch(() => null); // navigation in progress: poll again
}

const hasUser = async (p) => Boolean((await persistedUser(p))?.uid);

function firestoreUrl(path) {
  return `https://firestore.googleapis.com/v1/projects/${session.projectId}/databases/(default)/documents/${path}`;
}

async function firestoreGet(path, idToken) {
  const res = await fetch(firestoreUrl(path), idToken ? { headers: { Authorization: `Bearer ${idToken}` } } : {});
  const body = await res.text();
  return { status: res.status, body };
}

const signInLink = (p) => p.locator("a[href='/login']:visible", { hasText: "Sign in" });
const myTracksButton = (p) => p.locator("button[aria-label='Open My Tracks']:visible");

// The toolbar profile button is labelled with the profile name, else the email.
async function profileButton(p, expectedName) {
  const buttons = p.locator("button[title]:visible");
  await expect.poll(async () => {
    for (const title of await buttons.evaluateAll((els) => els.map((el) => el.getAttribute("title"))))
      if (title === expectedName) return true;
    return false;
  }, { timeout: 20_000, message: "toolbar profile button labelled with the signed-in identity" }).toBe(true);
  const titles = await buttons.evaluateAll((els) => els.map((el) => el.getAttribute("title")));
  return buttons.nth(titles.indexOf(expectedName));
}

async function expectSignedOutHome(p) {
  await expect(signInLink(p), "Sign in link for visitors").toHaveCount(1, { timeout: 20_000 });
  await expect(myTracksButton(p), "My Tracks button").toHaveCount(1);
  await expect(myTracksButton(p), "My Tracks is disabled for visitors").toBeDisabled();
  expect(await hasUser(p), "no persisted Firebase user").toBe(false);
}

test.beforeAll(async ({ browser }) => {
  const missing = ["E2E_EMAIL", "E2E_PASSWORD"].filter((k) => !process.env[k]?.trim());
  expect(missing, "required E2E secrets are missing (set them as repo secrets)").toEqual([]);
  expect(base, "PREVIEW_URL is not set").not.toBe("");
  context = await browser.newContext();
  trackServerErrors(context);
  page = await context.newPage();
});

test.afterAll(async () => {
  await context?.close();
});

test.afterEach(() => {
  expect(serverErrors, "5xx responses while loading the preview").toEqual([]);
});

test("[blocked] signed-out visitor gets no profile and cannot open My Tracks on /", async ({ browser }) => {
  const visitor = await browser.newContext();
  trackServerErrors(visitor);
  try {
    const p = await visitor.newPage();
    const res = await p.goto(base + "/");
    expect(res?.status(), "home page status").toBe(200);
    await expectSignedOutHome(p);
    await expect(p.getByRole("dialog"), "no profile or My Tracks dialog").toHaveCount(0);
  } finally {
    await visitor.close();
  }
});

test("[signed-in] signs in through the /login form and lands on / signed in", async () => {
  const res = await page.goto(base + "/login");
  expect(res?.status(), "login page status").toBe(200);
  await page.locator("#login-email").fill(email);
  await page.locator("#login-password").fill(password);
  await page.locator("form button[type='submit']").click();
  await page.waitForURL((url) => url.pathname === "/", { timeout: 30_000 });
  await expect.poll(() => hasUser(page), { timeout: 30_000, message: "Firebase user after sign-in" }).toBe(true);
  await expect(myTracksButton(page), "My Tracks is enabled when signed in").toBeEnabled({ timeout: 20_000 });
  await expect(signInLink(page), "no Sign in link when signed in").toHaveCount(0);

  const user = await persistedUser(page);
  const idToken = user?.stsTokenManager?.accessToken;
  expect(typeof idToken === "string" && idToken.length > 0, "ID token in the persisted session").toBe(true);
  const claims = JSON.parse(Buffer.from(idToken.split(".")[1], "base64url").toString("utf8"));
  expect(claims.sub, "ID token subject is the signed-in user").toBe(user.uid);
  expect(String(user.email).toLowerCase() === email.trim().toLowerCase(), "signed in as E2E_EMAIL").toBe(true);
  session = { uid: user.uid, email: user.email, projectId: claims.aud, idToken, displayName: user.displayName || "" };
});

test("[signed-in] profile menu shows the signed-in account", async () => {
  const profile = await firestoreGet(`users/${session.uid}`, session.idToken);
  expect([200, 404], "owner can read their profile document").toContain(profile.status);
  const profileName = profile.status === 200 ? JSON.parse(profile.body).fields?.displayName?.stringValue : "";
  session.profileLabel = profileName || session.displayName || session.email;

  await (await profileButton(page, session.profileLabel)).click();
  const dialog = page.getByRole("dialog", { name: "Your Profile" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("Signed in as")).toBeVisible();
  expect((await dialog.innerText()).toLowerCase().includes(email.trim().toLowerCase()), "profile shows the signed-in email").toBe(true);
  await expect(dialog.getByRole("button", { name: "Sign Out" })).toBeVisible();
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect(dialog).toHaveCount(0);
});

test("[signed-in] session survives a reload and My Tracks lists the user's Firestore tracks", async () => {
  await page.reload();
  await expect.poll(() => hasUser(page), { timeout: 30_000, message: "Firebase user after reload" }).toBe(true);
  await myTracksButton(page).click();
  const dialog = page.getByRole("dialog", { name: "My Tracks" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("Loading tracks…")).toHaveCount(0, { timeout: 30_000 });
  await expect(dialog.getByRole("alert"), "no Firestore error in My Tracks").toHaveCount(0);
  const uiCount = await dialog.locator("ul > li").count();
  if (uiCount === 0) await expect(dialog.getByText("No cloud tracks yet.")).toBeVisible();

  const res = await firestoreGet(`users/${session.uid}/tracks?pageSize=100`, session.idToken);
  expect(res.status, "owner can list their tracks with the session's ID token").toBe(200);
  expect((JSON.parse(res.body).documents || []).length, "My Tracks shows every track Firestore returns").toBe(uiCount);
  await dialog.getByRole("button", { name: "Close" }).first().click();
  await expect(dialog).toHaveCount(0);
});

test("[blocked] Firestore refuses the user's tracks and profile without a token", async () => {
  for (const path of [`users/${session.uid}/tracks`, `users/${session.uid}`]) {
    const res = await firestoreGet(path);
    expect(res.status, `anonymous read of ${path.replace(session.uid, "{uid}")}`).toBe(403);
    expect(res.body).toContain("PERMISSION_DENIED");
  }
});

test("[blocked] Firestore rejects a forged ID token", async () => {
  const res = await firestoreGet(`users/${session.uid}/tracks`, "forged.preview-smoke.token");
  expect(res.status, "forged bearer token").toBe(401);
  expect(res.body).toContain("UNAUTHENTICATED");
});

test("[blocked] signed-in user cannot read another user's tracks", async () => {
  const res = await firestoreGet(`users/${OTHER_UID}/tracks`, session.idToken);
  expect(res.status, "cross-user read with a valid ID token").toBe(403);
  expect(res.body).toContain("PERMISSION_DENIED");
});

test("[blocked] /login rejects a wrong password and stays signed out", async ({ browser }) => {
  const visitor = await browser.newContext();
  trackServerErrors(visitor);
  try {
    const p = await visitor.newPage();
    await p.goto(base + "/login");
    await p.locator("#login-email").fill(email);
    await p.locator("#login-password").fill(`preview-smoke-wrong-${Date.now()}`);
    await p.locator("form button[type='submit']").click();
    await expect(p.locator("form [role='alert']"), "sign-in error shown").toBeVisible({ timeout: 20_000 });
    expect(new URL(p.url()).pathname, "still on /login").toBe("/login");
    expect(await hasUser(p), "no persisted Firebase user").toBe(false);
  } finally {
    await visitor.close();
  }
});

test("[signed-in] Sign Out returns / to the visitor state, also after a reload", async () => {
  await (await profileButton(page, session.profileLabel)).click();
  const dialog = page.getByRole("dialog", { name: "Your Profile" });
  await dialog.getByRole("button", { name: "Sign Out" }).click();
  await expect.poll(() => hasUser(page), { timeout: 20_000, message: "Firebase user cleared after sign-out" }).toBe(false);
  await expectSignedOutHome(page);
  await page.reload();
  await expectSignedOutHome(page);
});
