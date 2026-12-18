import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";

const userSchema = z.object({
  id: z.string().min(1),
  username: z.string().min(1),
  passwordHash: z.string().min(1),
  role: z.enum(["admin", "manager", "assistant"]),
  status: z.enum(["active", "pending"]).optional(),
  assignedSessions: z.array(z.string()).optional(),
  allSessions: z.boolean().optional(),
  createdAt: z.string(),
  loginSessions: z
    .array(z.object({ id: z.uuid(), exp: z.number().int().positive() }))
    .max(16)
    .optional(),
});
export type DashboardUser = z.infer<typeof userSchema>;

export class UserStoreUnavailable extends Error {
  constructor(cause: unknown) {
    super("Dashboard user store is unavailable", { cause });
  }
}

const changeListeners = new Set<() => void>();

export function onDashboardUsersChanged(listener: () => void) {
  changeListeners.add(listener);
  return () => {
    changeListeners.delete(listener);
  };
}

export function createDashboardUserStore(file: string) {
  return {
    read(): DashboardUser[] {
      let raw: string;
      try {
        raw = readFileSync(file, "utf8");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw new UserStoreUnavailable(err);
      }
      try {
        const users = z.array(userSchema).min(1).parse(JSON.parse(raw));
        if (
          !users.some((u) => u.role === "admin" && u.status !== "pending") ||
          new Set(users.map((u) => u.username)).size !== users.length ||
          new Set(users.map((u) => u.id)).size !== users.length
        ) {
          throw new Error("Invalid dashboard users");
        }
        return users;
      } catch (err) {
        throw new UserStoreUnavailable(err);
      }
    },

    write(users: DashboardUser[], exclusive = false): boolean {
      const temp = `${file}.${randomUUID()}.tmp`;
      try {
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        writeFileSync(temp, JSON.stringify(users, null, 2), { mode: 0o600, flag: "wx" });
        if (exclusive)
          linkSync(temp, file); // Never replace a concurrent first admin.
        else renameSync(temp, file);
        // Notify only after the atomic write succeeds. Observer failures must not
        // turn an already committed update into a retryable error.
        for (const notify of changeListeners) {
          try {
            notify();
          } catch {
            /* Observers independently fail closed. */
          }
        }
        return true;
      } catch (err) {
        if (exclusive && (err as NodeJS.ErrnoException).code === "EEXIST") return false;
        throw new UserStoreUnavailable(err);
      } finally {
        rmSync(temp, { force: true });
      }
    },
  };
}

export const dashboardUserStore = createDashboardUserStore(
  join(process.cwd(), "data", "dashboard-users.json"),
);
