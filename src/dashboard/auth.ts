/**
 * Dashboard Auth — file-based user management with hashed passwords and JWT sessions.
 */

import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { type Context, Hono, type Next } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { sign, verify } from "hono/jwt";
import { getSavedSessionsWithMetadata, updateSessionMetadata } from "@/baileys/authState";
import connectionManager from "@/baileys/connectionManager";
import config from "@/config";
import { type DashboardUser, dashboardUserStore, UserStoreUnavailable } from "@/dashboard/userStore";
import logger from "@/lib/logger";
import { isSecureRequest, readJsonObject } from "@/lib/request";
import { hashPassword, verifyPassword } from "@/lib/runtime";
import { authRateLimit, getClientIp } from "@/middleware/rateLimit";
import { lockRemainingMs, recordLoginFailure, resetLoginFailures } from "@/services/loginGuard";

/** HttpOnly session cookie: the token never touches localStorage. */
const SESSION_COOKIE = "wa_dashboard_session";
const SESSION_TTL_SECONDS = 86400;

function setSessionCookie(c: Context, token: string): void {
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "Strict",
    path: "/dashboard",
    maxAge: SESSION_TTL_SECONDS,
    // Secure only over HTTPS so local http development still works.
    secure: isSecureRequest(c),
  });
}

function clearSessionCookie(c: Context): void {
  deleteCookie(c, SESSION_COOKIE, { path: "/dashboard" });
}

/** Response used when the dashboard JWT secret is not configured in production. */
function jwtMisconfiguredResponse(c: Context) {
  return c.json(
    {
      success: false,
      message:
        "Dashboard auth is disabled: DASHBOARD_JWT_SECRET is not set to a secure value. Set it in production to enable the dashboard.",
    },
    503,
  );
}

function getPasswordMinLength(): number {
  return config.dashboard.passwordMinLength;
}

function getUserStatus(user: DashboardUser): "active" | "pending" {
  return user.status || "active";
}

function normalizeAssignedSessions(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) => String(entry || "").trim())
    .filter(Boolean)
    .filter((entry, index, array) => array.indexOf(entry) === index);
}

const loadUsers = () => dashboardUserStore.read();
const saveUsers = (users: DashboardUser[]) => dashboardUserStore.write(users);

function generateId(): string {
  return `usr_${randomUUID()}`;
}

function bootstrapAvailable() {
  return config.dashboard.bootstrapToken.length >= 32;
}

function validBootstrapToken(token: unknown): boolean {
  if (!bootstrapAvailable() || typeof token !== "string" || token.length > 512) return false;
  const hash = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(hash(token), hash(config.dashboard.bootstrapToken));
}

export function hasUsers(): boolean {
  return loadUsers().length > 0;
}

/**
 * Replace who may *see* a session without owning it. Admin-only caller; the owner
 * is untouched because ownership is edited separately.
 */
export function setSessionAssignees(sessionId: string, userIds: string[]): string[] {
  const wanted = new Set(userIds.filter(Boolean));
  const users = loadUsers();
  let changed = false;

  for (const user of users) {
    const assigned = user.assignedSessions || [];
    const has = assigned.includes(sessionId);
    const should = wanted.has(user.id);
    if (has === should) continue;
    user.assignedSessions = should
      ? [...assigned, sessionId]
      : assigned.filter((id) => id !== sessionId);
    changed = true;
  }

  if (changed) saveUsers(users);
  return users.filter((u) => (u.assignedSessions || []).includes(sessionId)).map((u) => u.id);
}

/** Lightweight user list for admin-side pickers (no hashes, no status logic). */
export function listDashboardUsers(): Array<{
  id: string;
  username: string;
  role: DashboardUser["role"];
  assignedSessions: string[];
  allSessions: boolean;
}> {
  return loadUsers().map((user) => ({
    id: user.id,
    username: user.username,
    role: user.role,
    assignedSessions: user.assignedSessions || [],
    allSessions: user.allSessions === true,
  }));
}

export function findDashboardUserById(userId: string): DashboardUser | undefined {
  return loadUsers().find((user) => user.id === userId);
}

type LoginClaims = { sub: string; sid: string; exp: number; scope: "dashboard" | "stream" };

export type DashboardUserPayload = LoginClaims & {
  username: string;
  role: DashboardUser["role"];
  allSessions: boolean;
  assignedSessions: string[];
};

type DashboardEnv = { Variables: { dashboardUser: DashboardUserPayload } };

function newLogin(user: DashboardUser): LoginClaims {
  const now = Math.floor(Date.now() / 1000);
  const login = { id: randomUUID(), exp: now + SESSION_TTL_SECONDS };
  // Cap concurrent logins and keep only unexpired records.
  user.loginSessions = [...(user.loginSessions ?? []).filter(({ exp }) => exp > now).slice(-15), login];
  return { sub: user.id, sid: login.id, exp: login.exp, scope: "dashboard" };
}

export function currentDashboardPrincipal(claims: LoginClaims): DashboardUserPayload | null {
  if (claims.exp <= Math.floor(Date.now() / 1000)) return null;
  const user = findDashboardUserById(claims.sub);
  if (!user || getUserStatus(user) !== "active") return null;
  if (!user.loginSessions?.some(({ id, exp }) => id === claims.sid && exp >= claims.exp)) return null;
  return {
    ...claims,
    username: user.username,
    role: user.role,
    allSessions: user.allSessions === true,
    assignedSessions: user.assignedSessions ?? [],
  };
}

const dashboardAuth = new Hono<DashboardEnv>();

dashboardAuth.onError((err, c) => {
  if (err instanceof UserStoreUnavailable) {
    logger.error("[Dashboard] User store unavailable; inspect the server data before retrying");
    return c.json({ success: false, message: err.message }, 503);
  }
  logger.error("[Dashboard] Authentication request failed: %s", err.message);
  return c.json({ success: false, message: "Authentication request failed" }, 500);
});

/**
 * POST /dashboard/api/auth/login
 */
dashboardAuth.post("/login", authRateLimit, async (c) => {
  if (config.dashboard.jwtMisconfigured) return jwtMisconfiguredResponse(c);

  const { username, password } = (await readJsonObject(c.req)) ?? {};

  if (typeof username !== "string" || !username || typeof password !== "string" || !password) {
    return c.json({ success: false, message: "Username and password required" }, 400);
  }

  const users = loadUsers();
  const normalizedLogin = String(username).toLowerCase().trim();
  const ip = getClientIp(c);

  const lockMs = lockRemainingMs(normalizedLogin, ip);
  if (lockMs > 0) {
    c.header("Retry-After", String(Math.ceil(lockMs / 1000)));
    return c.json(
      {
        success: false,
        code: "ACCOUNT_LOCKED",
        message: "Too many failed login attempts. Try again later.",
        retryable: true,
      },
      429,
    );
  }

  const user = users.find((u) => u.username === normalizedLogin);

  if (!user) {
    recordLoginFailure(normalizedLogin, ip);
    return c.json(
      {
        success: false,
        code: "INVALID_CREDENTIALS",
        message: "Invalid credentials",
        retryable: false,
      },
      401,
    );
  }

  const valid = await verifyPassword(password, user.passwordHash);
  if (!valid) {
    recordLoginFailure(normalizedLogin, ip);
    return c.json(
      {
        success: false,
        code: "INVALID_CREDENTIALS",
        message: "Invalid credentials",
        retryable: false,
      },
      401,
    );
  }

  resetLoginFailures(normalizedLogin, ip);

  const latest = loadUsers();
  const principal = latest.find((u) => u.id === user.id);
  if (!principal || principal.passwordHash !== user.passwordHash) {
    return c.json({ success: false, message: "Account changed. Sign in again." }, 401);
  }
  if (getUserStatus(principal) !== "active") {
    return c.json({ success: false, message: "Your account is pending admin approval" }, 403);
  }

  const claims = newLogin(principal);
  saveUsers(latest);
  const token = await sign(claims, config.dashboard.jwtSecret);

  setSessionCookie(c, token);
  return c.json({
    success: true,
    data: {
      token,
      user: { id: principal.id, username: principal.username, role: principal.role },
    },
  });
});

/**
 * POST /dashboard/api/auth/register
 */
dashboardAuth.post("/register", authRateLimit, async (c) => {
  if (config.dashboard.jwtMisconfigured) return jwtMisconfiguredResponse(c);

  const initial = loadUsers();
  const bootstrap = initial.length === 0;
  const { username, password, bootstrapToken } = (await readJsonObject(c.req)) ?? {};
  if (bootstrap && !validBootstrapToken(bootstrapToken)) {
    return c.json({ success: false, message: "A valid dashboard setup token is required" }, 403);
  }
  if (!bootstrap && !config.dashboard.registrationEnabled) {
    return c.json({ success: false, message: "Registration is disabled" }, 403);
  }
  if (typeof username !== "string" || typeof password !== "string" || !username || !password) {
    return c.json({ success: false, message: "Username and password required" }, 400);
  }

  // Username standardization: lowercase, alphanumeric + underscores, 3-30 chars
  const normalizedUsername = String(username).toLowerCase().trim();
  if (!/^[a-z][a-z0-9_]{2,29}$/.test(normalizedUsername)) {
    return c.json(
      {
        success: false,
        message:
          "Username must be 3-30 characters, start with a letter, and contain only lowercase letters, numbers, and underscores",
      },
      400,
    );
  }

  const minPasswordLength = getPasswordMinLength();
  if (password.length < minPasswordLength) {
    return c.json(
      { success: false, message: `Password must be at least ${minPasswordLength} characters` },
      400,
    );
  }

  const passwordHash = await hashPassword(password);
  const users = loadUsers();
  if (bootstrap !== (users.length === 0)) {
    return c.json({ success: false, message: "Dashboard setup state changed. Reload and try again." }, 409);
  }
  if (users.some((u) => u.username === normalizedUsername)) {
    return c.json({ success: false, message: "Username already exists" }, 409);
  }
  const role: DashboardUser["role"] = bootstrap ? "admin" : "assistant";
  const shouldRequireApproval = !bootstrap && config.dashboard.registrationRequireApproval;
  const status: "active" | "pending" = shouldRequireApproval ? "pending" : "active";

  const newUser: DashboardUser = {
    id: generateId(),
    username: normalizedUsername,
    passwordHash,
    role,
    status,
    assignedSessions: [],
    allSessions: false,
    createdAt: new Date().toISOString(),
  };

  const claims = status === "active" ? newLogin(newUser) : null;
  if (!dashboardUserStore.write([...users, newUser], bootstrap)) {
    return c.json({ success: false, message: "Dashboard setup is already complete" }, 409);
  }

  logger.info("[Dashboard] New user registered: %s (role: %s)", username, role);

  if (!claims) {
    return c.json({
      success: true,
      message: "Registration submitted. Please wait for admin approval.",
      data: {
        requiresApproval: true,
      },
    });
  }

  const token = await sign(claims, config.dashboard.jwtSecret);

  setSessionCookie(c, token);
  return c.json({
    success: true,
    message: bootstrap ? "Admin account created" : "Account registered",
    data: {
      token,
      user: { id: newUser.id, username: newUser.username, role: newUser.role },
    },
  });
});

/**
 * GET /dashboard/api/auth/me
 */
dashboardAuth.get("/me", dashboardAuthMiddleware, (c) => {
  const { sub, username, role } = c.get("dashboardUser");
  return c.json({ success: true, data: { id: sub, username, role } });
});

/**
 * POST /dashboard/api/auth/logout
 * Revokes the current login and clears its HttpOnly cookie.
 */
dashboardAuth.post("/logout", dashboardAuthMiddleware, (c) => {
  const { sub, sid } = c.get("dashboardUser");
  const users = loadUsers();
  const user = users.find((u) => u.id === sub);
  if (user) {
    user.loginSessions = user.loginSessions?.filter(({ id }) => id !== sid);
    saveUsers(users);
  }
  clearSessionCookie(c);
  return c.json({ success: true, message: "Logged out" });
});

/**
 * GET /dashboard/api/auth/stream-token
 * Issue short-lived token for SSE/EventSource connections.
 */
dashboardAuth.get("/stream-token", dashboardAuthMiddleware, async (c) => {
  const { sub, sid, exp } = c.get("dashboardUser");
  const now = Math.floor(Date.now() / 1000);
  const expiresInSeconds = Math.min(120, exp - now);
  const token = await sign({ sub, sid, scope: "stream", exp: now + expiresInSeconds }, config.dashboard.jwtSecret);

  return c.json({ success: true, data: { token, expiresInSeconds } });
});

/**
 * GET /dashboard/api/auth/status
 * Public endpoint to check if setup is needed
 */
dashboardAuth.get("/status", (c) => {
  const users = loadUsers();
  return c.json({
    success: true,
    data: {
      hasUsers: users.length > 0,
      registrationEnabled: users.length > 0 && config.dashboard.registrationEnabled,
      bootstrapEnabled: users.length === 0 && bootstrapAvailable(),
      registrationRequireApproval: config.dashboard.registrationRequireApproval,
      passwordMinLength: getPasswordMinLength(),
    },
  });
});

/**
 * Middleware to verify dashboard JWT token
 */
export async function dashboardAuthMiddleware(c: Context, next: Next) {
  if (config.dashboard.jwtMisconfigured) return jwtMisconfiguredResponse(c);

  const monitorStream = c.req.method === "GET" && c.req.path === "/dashboard/api/events/stream";
  const tokenFromHeader = /^Bearer\s+(.+)$/i.exec(c.req.header("Authorization") ?? "")?.[1].trim();
  const primary = getCookie(c, SESSION_COOKIE) || tokenFromHeader;
  const token = primary || (monitorStream ? c.req.query("token") : undefined);
  if (!token) return c.json({ success: false, message: "Not authenticated" }, 401);

  const invalid = () => c.json({ success: false, message: "Invalid or expired token" }, 401);
  const payload = await verify(token, config.dashboard.jwtSecret, "HS256").catch(() => null);
  if (typeof payload?.sub !== "string" || typeof payload.sid !== "string" ||
      typeof payload.exp !== "number" || !Number.isSafeInteger(payload.exp)) return invalid();
  const { sub, sid, exp, scope } = payload;
  if (scope !== "stream" && scope !== "dashboard") return invalid();
  if ((scope === "stream" && !monitorStream) || (scope === "dashboard" && !primary)) return invalid();
  const principal = currentDashboardPrincipal({ sub, sid, exp, scope });
  if (!principal) return invalid();
  c.set("dashboardUser", principal);
  return next();
}

/**
 * PUT /dashboard/api/auth/password
 * Change current user password
 */
dashboardAuth.put("/password", dashboardAuthMiddleware, async (c) => {
  const userPayload = c.get("dashboardUser") as DashboardUserPayload;
  const { currentPassword, newPassword } = (await readJsonObject(c.req)) ?? {};

  if (typeof currentPassword !== "string" || !currentPassword || typeof newPassword !== "string" || !newPassword) {
    return c.json({ success: false, message: "Current and new password required" }, 400);
  }

  const minPasswordLength = getPasswordMinLength();
  if (newPassword.length < minPasswordLength) {
    return c.json(
      { success: false, message: `New password must be at least ${minPasswordLength} characters` },
      400,
    );
  }

  const users = loadUsers();
  const userIndex = users.findIndex((u) => u.id === userPayload.sub);
  if (userIndex === -1) return c.json({ success: false, message: "User not found" }, 404);

  const previousHash = users[userIndex].passwordHash;
  const valid = await verifyPassword(currentPassword, previousHash);
  if (!valid) {
    return c.json({ success: false, message: "Incorrect current password" }, 401);
  }

  const updatedHash = await hashPassword(newPassword);
  const latest = loadUsers();
  const user = latest.find((u) => u.id === userPayload.sub);
  if (!user || user.passwordHash !== previousHash || getUserStatus(user) !== "active" ||
      !user.loginSessions?.some(({id}) => id === userPayload.sid)) {
    return c.json({ success: false, message: "Account changed. Sign in again." }, 409);
  }
  user.passwordHash = updatedHash;
  user.loginSessions = [];
  saveUsers(latest);
  clearSessionCookie(c);

  return c.json({ success: true, message: "Password updated successfully" });
});

/**
 * POST /dashboard/api/auth/users
 * Create a user directly (Admin only). Ignores the public registration flags.
 */
dashboardAuth.post("/users", dashboardAuthMiddleware, async (c) => {
  const userPayload = c.get("dashboardUser") as DashboardUserPayload;
  if (userPayload.role !== "admin")
    return c.json({ success: false, message: "Forbidden: Admin only" }, 403);

  const body = (await readJsonObject(c.req)) ?? {};
  const username = String(body.username || "")
    .toLowerCase()
    .trim();
  const password = String(body.password || "");
  const role = body.role;
  const minLength = getPasswordMinLength();

  if (!/^[a-z][a-z0-9_]{2,29}$/.test(username)) {
    return c.json(
      {
        success: false,
        message:
          "Username must be 3-30 characters, start with a letter, and use only a-z, 0-9 and _",
      },
      400,
    );
  }
  if (password.length < minLength) {
    return c.json(
      { success: false, message: `Password must be at least ${minLength} characters` },
      400,
    );
  }
  if (role !== "admin" && role !== "manager" && role !== "assistant") {
    return c.json(
      { success: false, message: "Invalid role (must be admin, manager, or assistant)" },
      400,
    );
  }

  const passwordHash = await hashPassword(password);
  const users = loadUsers();
  const actor = users.find((u) => u.id === userPayload.sub);
  if (!actor || actor.role !== "admin" || getUserStatus(actor) !== "active") {
    return c.json({ success: false, message: "Forbidden: Admin only" }, 403);
  }
  if (users.some((u) => u.username === username)) {
    return c.json({ success: false, message: "Username already exists" }, 409);
  }

  const newUser: DashboardUser = {
    id: generateId(),
    username,
    passwordHash,
    role,
    status: "active",
    assignedSessions: [],
    createdAt: new Date().toISOString(),
  };

  users.push(newUser);
  saveUsers(users);
  logger.info(
    "[Dashboard] Admin %s created user %s (role: %s)",
    userPayload.username,
    username,
    role,
  );

  return c.json(
    { success: true, data: { id: newUser.id, username, role }, message: "User created" },
    201,
  );
});

/**
 * GET /dashboard/api/auth/users
 * List all users (Admin only)
 */
dashboardAuth.get("/users", dashboardAuthMiddleware, (c) => {
  const userPayload = c.get("dashboardUser") as DashboardUserPayload;
  if (userPayload.role !== "admin")
    return c.json({ success: false, message: "Forbidden: Admin only" }, 403);

  const ownedCounts = new Map<string, number>();
  for (const session of connectionManager.listSessions()) {
    if (!session.ownerId) continue;
    ownedCounts.set(session.ownerId, (ownedCounts.get(session.ownerId) || 0) + 1);
  }

  const users = loadUsers().map((u) => ({
    id: u.id,
    username: u.username,
    role: u.role,
    status: getUserStatus(u),
    assignedSessions: u.assignedSessions || [],
    allSessions: u.allSessions === true,
    sessionCount: ownedCounts.get(u.id) || 0,
    createdAt: u.createdAt,
  }));
  return c.json({ success: true, data: users });
});

/**
 * PUT /dashboard/api/auth/users/:id/sessions
 * Update lightweight dashboard-only session assignments (Admin only)
 */
dashboardAuth.put("/users/:id/sessions", dashboardAuthMiddleware, async (c) => {
  const userPayload = c.get("dashboardUser") as DashboardUserPayload;
  if (userPayload.role !== "admin")
    return c.json({ success: false, message: "Forbidden: Admin only" }, 403);

  const targetId = c.req.param("id") ?? "";
  const body = await readJsonObject(c.req);
  if (!body) return c.json({ success: false, message: "Expected session assignments" }, 400);
  const assignedSessions = normalizeAssignedSessions(body.assignedSessions);

  const users = loadUsers();
  const userIndex = users.findIndex((u) => u.id === targetId);
  if (userIndex === -1) return c.json({ success: false, message: "User not found" }, 404);

  users[userIndex].assignedSessions = assignedSessions;
  // Only managers can be granted every session; assistants always use the list.
  users[userIndex].allSessions = users[userIndex].role === "manager" && body.allSessions === true;
  saveUsers(users);

  return c.json({ success: true, message: "Assigned sessions updated" });
});

/**
 * PUT /dashboard/api/auth/users/:id/approve
 * Approve a pending user (Admin only)
 */
dashboardAuth.put("/users/:id/approve", dashboardAuthMiddleware, (c) => {
  const userPayload = c.get("dashboardUser") as DashboardUserPayload;
  if (userPayload.role !== "admin")
    return c.json({ success: false, message: "Forbidden: Admin only" }, 403);

  const targetId = c.req.param("id");
  const users = loadUsers();
  const userIndex = users.findIndex((u) => u.id === targetId);
  if (userIndex === -1) return c.json({ success: false, message: "User not found" }, 404);

  users[userIndex].status = "active";
  saveUsers(users);
  return c.json({ success: true, message: "User approved" });
});

/**
 * PUT /dashboard/api/auth/users/:id/role
 * Change user role (Admin only)
 */
dashboardAuth.put("/users/:id/role", dashboardAuthMiddleware, async (c) => {
  const userPayload = c.get("dashboardUser") as DashboardUserPayload;
  if (userPayload.role !== "admin")
    return c.json({ success: false, message: "Forbidden: Admin only" }, 403);

  const targetId = c.req.param("id");
  const body = (await readJsonObject(c.req)) ?? {};

  if (body.role !== "admin" && body.role !== "manager" && body.role !== "assistant") {
    return c.json(
      { success: false, message: "Invalid role (must be admin, manager, or assistant)" },
      400,
    );
  }

  const users = loadUsers();

  // Prevent removing the last admin
  if (body.role !== "admin") {
    const adminCount = users.filter((u) => u.role === "admin").length;
    const targetIsAdmin = users.find((u) => u.id === targetId)?.role === "admin";
    if (adminCount <= 1 && targetIsAdmin) {
      return c.json({ success: false, message: "Cannot demote the last admin" }, 400);
    }
  }

  const userIndex = users.findIndex((u) => u.id === targetId);
  if (userIndex === -1) return c.json({ success: false, message: "User not found" }, 404);

  users[userIndex].role = body.role;
  if (body.role !== "manager") users[userIndex].allSessions = false;
  saveUsers(users);

  return c.json({ success: true, message: "Role updated" });
});

/**
 * DELETE /dashboard/api/auth/users/:id
 * Delete a user (Admin only)
 */
dashboardAuth.delete("/users/:id", dashboardAuthMiddleware, async (c) => {
  const userPayload = c.get("dashboardUser") as DashboardUserPayload;
  if (userPayload.role !== "admin")
    return c.json({ success: false, message: "Forbidden: Admin only" }, 403);

  const targetId = c.req.param("id");

  // Prevent self-deletion
  if (targetId === userPayload.sub) {
    return c.json({ success: false, message: "Cannot delete your own account" }, 400);
  }

  let users = loadUsers();

  // Prevent deleting the last admin
  const targetIsAdmin = users.find((u) => u.id === targetId)?.role === "admin";
  if (targetIsAdmin) {
    const adminCount = users.filter((u) => u.role === "admin").length;
    if (adminCount <= 1) {
      return c.json({ success: false, message: "Cannot delete the last admin" }, 400);
    }
  }

  const revokeSessions = c.req.query("revokeSessions") === "true";
  const ownedSessions = revokeSessions
    ? connectionManager
        .listSessions()
        .filter((session) => session.ownerId === targetId)
        .map((session) => session.sessionId)
    : [];

  const initialCount = users.length;
  users = users.filter((u) => u.id !== targetId);

  if (users.length === initialCount) {
    return c.json({ success: false, message: "User not found" }, 404);
  }

  saveUsers(users);

  let revoked = 0;
  for (const sessionId of ownedSessions) {
    try {
      // Logs out, deletes the auth credentials and the stored metadata.
      await connectionManager.deleteSession(sessionId);
      revoked += 1;
    } catch (error) {
      logger.warn(
        "[Dashboard] Failed to revoke session %s of deleted user %s: %s",
        sessionId,
        targetId,
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  logger.info(
    "[Dashboard] Admin %s deleted user %s (revoked sessions: %d)",
    userPayload.username,
    targetId,
    revoked,
  );

  return c.json({
    success: true,
    message: revoked > 0 ? `User deleted; ${revoked} session(s) revoked` : "User deleted",
    data: { revokedSessions: revoked },
  });
});

export default dashboardAuth;
