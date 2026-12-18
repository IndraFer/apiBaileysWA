import { spyOn } from "bun:test";
import { randomUUID } from "node:crypto";
import { sign } from "hono/jwt";
import config from "@/config";
import { type DashboardUser, dashboardUserStore } from "@/dashboard/userStore";

/** In-memory fixture accounts; the real API still verifies and resolves every token. */
export function dashboardIdentityFixture() {
  let users: DashboardUser[] = [];
  let restore = () => {};
  return {
    start() {
      users = [];
      const read = spyOn(dashboardUserStore, "read").mockImplementation(() =>
        structuredClone(users),
      );
      const write = spyOn(dashboardUserStore, "write").mockImplementation((next) => {
        users = structuredClone(next);
        return true;
      });
      restore = () => {
        read.mockRestore();
        write.mockRestore();
      };
    },
    stop() {
      restore();
    },
    async sign(sub: string, username: string, role: DashboardUser["role"]) {
      let user = users.find((entry) => entry.id === sub);
      if (!user) {
        user = {
          id: sub,
          username,
          role,
          passwordHash: "unused-fixture",
          createdAt: new Date().toISOString(),
        };
        users.push(user);
      }
      const sid = randomUUID();
      const exp = Math.floor(Date.now() / 1000) + 86_400;
      user.loginSessions = [...(user.loginSessions ?? []), { id: sid, exp }];
      return sign({ sub, sid, exp, scope: "dashboard" }, config.dashboard.jwtSecret);
    },
  };
}
