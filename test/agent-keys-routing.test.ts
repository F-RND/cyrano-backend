// Copyright 2026 Fimbriata R&D Services, LLC
// SPDX-License-Identifier: Apache-2.0

import { beforeEach, describe, expect, it } from "vitest";
import worker, { agentKeysInnerUrl } from "../src/index.js";
import { RegistryDO } from "../src/registry-do.js";
import type { Env } from "../src/env.js";

// `/agent-keys` proxies the rest of its path to the registry singleton, which
// also serves tenant administration and the DO-to-DO internals. These run the
// real router against the real registry, so a path the router passes and the
// registry answers shows up here whichever side changes.

class FakeStorage {
  readonly map = new Map<string, unknown>();
  async get<T>(key: string): Promise<T | undefined> {
    return this.map.get(key) as T | undefined;
  }
  async put(key: string | Record<string, unknown>, value?: unknown): Promise<void> {
    if (typeof key === "string") this.map.set(key, structuredClone(value));
    else for (const [k, v] of Object.entries(key)) this.map.set(k, structuredClone(v));
  }
  async delete(key: string): Promise<boolean> {
    return this.map.delete(key);
  }
  async list<T>({ prefix = "" }: { prefix?: string } = {}): Promise<Map<string, T>> {
    return new Map([...this.map].filter(([k]) => k.startsWith(prefix)).sort() as [string, T][]);
  }
  async transaction<T>(fn: (txn: FakeStorage) => Promise<T>): Promise<T> {
    return fn(this);
  }
}

const OPERATOR = "operator-token-for-tests";

describe("/agent-keys path confinement", () => {
  let env: Env;
  let reached: string[];

  const call = (token: string, method: string, path: string, body?: unknown) =>
    worker.fetch(
      new Request(`https://worker.test${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      env,
    );

  const mintTenant = async (label: string) => {
    const res = await call(OPERATOR, "POST", "/tenant-users", { label });
    expect(res.status).toBe(200);
    return ((await res.json()) as { token: string }).token;
  };

  const tenantLabels = async () => {
    const res = await call(OPERATOR, "GET", "/tenant-users");
    return JSON.stringify(await res.json());
  };

  beforeEach(() => {
    const ctx = {
      storage: new FakeStorage(),
      blockConcurrencyWhile: async (fn: () => Promise<void>) => fn(),
    } as unknown as DurableObjectState;
    const registry = new RegistryDO(ctx, {} as Env);
    reached = [];
    const stub = {
      fetch: (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        reached.push(`${request.method} ${new URL(request.url).pathname}`);
        return registry.fetch(request);
      },
    };
    env = {
      AUTH_TOKEN: OPERATOR,
      REGISTRY_DO: { idFromName: () => "registry", get: () => stub },
    } as unknown as Env;
  });

  it("keeps a tenant out of tenant administration", async () => {
    const mallory = await mintTenant("mallory");
    const alice = await mintTenant("alice");
    const before = await tenantLabels();

    for (const [method, path, body] of [
      ["GET", "/agent-keys/users"],
      ["POST", "/agent-keys/users", { label: "minted-by-tenant" }],
      ["DELETE", "/agent-keys/users/alice"],
      ["DELETE", "/agent-keys//x/users/alice"],
      ["GET", "/agent-keys/x/../users"],
    ] as [string, string, unknown?][]) {
      const res = await call(mallory, method, path, body);
      expect(res.status, `${method} ${path}`).toBe(404);
    }

    expect(await tenantLabels()).toBe(before);
    expect((await call(alice, "GET", "/agent-keys")).status).toBe(200);
  });

  it("keeps every caller out of the registry's internal routes", async () => {
    const mallory = await mintTenant("mallory");
    for (const token of [mallory, OPERATOR]) {
      reached = [];
      for (const prefix of ["/agent-keys/", "/agent-keys//", "/agent-keys//x/", "/agent-keys/\\x/", "/agent-keys///x/", "/agent-keys/./"]) {
        for (const [method, route] of [
          ["GET", "_latest"],
          ["GET", "_costs"],
          ["GET", "_bugreport"],
          ["POST", "_license/mint"],
          ["POST", "_promo"],
          ["POST", "_validate_user"],
        ] as const) {
          const res = await call(token, method, `${prefix}${route}`, method === "POST" ? {} : undefined);
          expect(res.status, `${method} ${prefix}${route}`).toBe(404);
        }
      }
      // Never handed to a registry route: anything forwarded kept its full path.
      expect(reached.filter((r) => / \/(_(?!validate_user)|users)/.test(r))).toEqual([]);
    }
  });

  it("still mints, lists, updates and revokes a tenant's own keys", async () => {
    const alice = await mintTenant("alice");
    const mallory = await mintTenant("mallory");
    // Labels are free text; the app puts them in the path.
    for (const label of ["Claude", "Claude / work", "users-helper"]) {
      expect((await call(alice, "POST", "/agent-keys", { label })).status).toBe(200);
    }
    const list = async (token: string) =>
      ((await (await call(token, "GET", "/agent-keys")).json()) as { keys: { label: string }[] }).keys.map((k) => k.label);
    expect(await list(alice)).toEqual(["Claude", "Claude / work", "users-helper"]);
    expect(await list(mallory)).toEqual([]);

    expect((await call(mallory, "DELETE", "/agent-keys/Claude")).status).toBe(403);
    expect((await call(alice, "PATCH", "/agent-keys/Claude", { receives_context: false })).status).toBe(200);
    expect((await call(alice, "DELETE", "/agent-keys/Claude%20/%20work")).status).toBe(200);
    expect((await call(alice, "DELETE", "/agent-keys/Claude")).status).toBe(200);
    expect(await list(alice)).toEqual(["users-helper"]);
  });

  it("keeps the checked path and the forwarded path the same string", () => {
    expect(agentKeysInnerUrl("/")?.href).toBe("https://registry/");
    expect(agentKeysInnerUrl("//x/_promo")?.href).toBe("https://registry//x/_promo");
    expect(agentKeysInnerUrl("/users")).toBeNull();
    expect(agentKeysInnerUrl("/users/alice")).toBeNull();
    expect(agentKeysInnerUrl("/_promo")).toBeNull();
    expect(agentKeysInnerUrl("/users-helper")?.pathname).toBe("/users-helper");
  });
});
