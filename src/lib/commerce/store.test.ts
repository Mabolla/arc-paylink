import { afterEach, describe, expect, it, vi } from "vitest";
const sdk = vi.hoisted(() => ({ get: vi.fn(), head: vi.fn(), put: vi.fn(), list: vi.fn() }));
vi.mock("@vercel/blob", () => sdk);
import { blobCommerceStore } from "./store";
import { ARC_CHAIN_ID } from "../arc";
const root = `commerce/v2/prj_paylink/preview/chain-${ARC_CHAIN_ID}/`;

function response(value: unknown, etag: string) {
  return { statusCode: 200, stream: new Response(JSON.stringify(value)).body, blob: { etag } };
}
afterEach(() => { vi.resetAllMocks(); vi.unstubAllEnvs(); });
function store(env = "preview", project = "prj_paylink") {
  vi.stubEnv("BLOB_READ_WRITE_TOKEN", "test-private-token");
  vi.stubEnv("VERCEL", "1");
  vi.stubEnv("VERCEL_ENV", env);
  vi.stubEnv("VERCEL_PROJECT_ID", project);
  return blobCommerceStore();
}

describe("commerce deployment boundaries", () => {
  const legacy = `commerce/v1/chain-${ARC_CHAIN_ID}/`;
  function sharedBlob() {
    const data = new Map<string, unknown>();
    sdk.get.mockImplementation(path => data.has(path) ? response(data.get(path), '"v1"') : null);
    sdk.put.mockImplementation((path, body, options) => {
      if (data.has(path) && !options.allowOverwrite) throw new Error("already exists");
      data.set(path, JSON.parse(body));
    });
    sdk.list.mockImplementation(({ prefix }) => ({
      blobs: [...data.keys()].filter(p => p.startsWith(prefix)).map(pathname => ({ pathname })),
    }));
    return data;
  }

  it("isolates reads, writes and lists by environment and project without pilot fallback", async () => {
    const data = sharedBlob();
    data.set(legacy + "orders/pilot.json", {});
    const preview = store();
    const live = store("production");
    const monitor = store("production", "prj_monitor");
    await preview.write("orders/a.json", "preview");
    expect(await live.read("orders/a.json")).toBeUndefined();
    expect(await live.read("orders/pilot.json")).toBeUndefined();
    expect((await live.list("orders/")).paths).toEqual([]);
    await live.write("orders/a.json", "live");
    expect((await monitor.list("orders/")).paths).toEqual([]);
    expect((await preview.read("orders/a.json"))?.value).toBe("preview");
    expect((await live.read("orders/a.json"))?.value).toBe("live");
    expect((await live.list("orders/")).paths).toEqual(["orders/a.json"]);
    await expect(live.read("../preview/orders/a.json")).rejects.toMatchObject({ status: 400 });
  });

  it("reserves a transfer once across scopes and keeps historical claims spent", async () => {
    const data = sharedBlob();
    const path = `transfers/0x${"a".repeat(64)}.json`;
    const old = `transfers/0x${"b".repeat(64)}.json`;
    const claim = { orderId: "same-id" };
    data.set(legacy + old, claim);
    const preview = store();
    const live = store("production");
    await preview.write(path, claim);
    expect((await preview.read(path))?.value).toMatchObject(claim);
    await expect(preview.write(path, claim, '"v1"')).rejects.toMatchObject({ status: 409 });
    for (const key of [path, old]) {
      await expect(live.read(key)).rejects.toMatchObject({ status: 409 });
      await expect(live.write(key, claim)).rejects.toMatchObject({ status: 409 });
    }
  });

  it("rejects ambiguous hosted configuration before accessing Blob", () => {
    expect(() => store("production", "")).toThrow(/scope/);
    expect(() => store("preview", "prj_../bad")).toThrow(/scope/);
    expect(() => store("unknown")).toThrow(/scope/);
    expect(() => store("")).toThrow(/scope/);
  });
});

describe("private Blob conditional record versions", () => {
  it("uses an uncached body and its strong version without extra metadata reads", async () => {
    sdk.get.mockResolvedValue(response({ count: 1 }, '"version-1"'));
    const s = store();
    const saved = await s.read("monitor.json");
    expect(saved).toEqual({ value: { count: 1 }, version: '"version-1"' });
    expect(sdk.get).toHaveBeenCalledWith(root + "monitor.json", expect.objectContaining({ access: "private", useCache: false, headers: { "Accept-Encoding": "identity" } }));
    expect(sdk.head).not.toHaveBeenCalled();
    await s.write("monitor.json", { count: 2 }, saved!.version);
    expect(sdk.put).toHaveBeenCalledWith(root + "monitor.json", '{"count":2}', expect.objectContaining({ allowOverwrite: true, ifMatch: '"version-1"' }));
  });

  it("uses authoritative matching metadata for a transformed weak HTTP version", async () => {
    sdk.get.mockResolvedValue(response({ count: 1 }, 'W/"version-1"'));
    sdk.head.mockResolvedValue({ etag: '"version-1"' });
    const s = store();
    const saved = await s.read("monitor.json");
    expect(saved!.version).toBe('"version-1"');
    await s.write("monitor.json", { count: 2 }, saved!.version);
    expect(sdk.put.mock.calls[0][2].ifMatch).toBe('"version-1"');
    expect(sdk.head).toHaveBeenCalledTimes(1);
  });

  it("binds unrelated or missing content tags to a fresh body between stable authoritative versions", async () => {
    sdk.get.mockResolvedValueOnce(response({ count: 1 }, ""))
      .mockResolvedValueOnce(response({ count: 2 }, 'W/"http-transform-tag"'));
    sdk.head.mockResolvedValue({ etag: '"object-version-2"' });
    const saved = await store().read("monitor.json");
    expect(saved).toEqual({ value: { count: 2 }, version: '"object-version-2"' });
    expect(sdk.get).toHaveBeenCalledTimes(2);
    expect(sdk.head).toHaveBeenCalledTimes(2);
  });

  it("rejects a metadata change across the fallback body read without any write", async () => {
    sdk.get.mockResolvedValueOnce(response({ count: 1 }, 'W/"http-tag"'))
      .mockResolvedValueOnce(response({ count: 2 }, 'W/"http-tag-2"'));
    sdk.head.mockResolvedValueOnce({ etag: '"before"' }).mockResolvedValueOnce({ etag: '"after"' });
    await expect(store().read("monitor.json")).rejects.toMatchObject({ status: 409 });
    expect(sdk.put).not.toHaveBeenCalled();
  });

  it("fails closed for missing authoritative versions and never passes a weak update version to put", async () => {
    sdk.get.mockResolvedValue(response({ count: 1 }, 'W/"http-tag"'));
    sdk.head.mockResolvedValue({ etag: "" });
    const s = store();
    await expect(s.read("monitor.json")).rejects.toMatchObject({ status: 503 });
    await expect(s.write("monitor.json", {}, 'W/"weak"')).rejects.toMatchObject({ status: 503 });
    await expect(s.write("monitor.json", {}, "")).rejects.toMatchObject({ status: 503 });
    expect(sdk.put).not.toHaveBeenCalled();
  });

  it("keeps creation non-overwriting and conditional conflicts visible", async () => {
    const s = store();
    await s.write("new.json", {});
    expect(sdk.put.mock.calls[0][2]).toMatchObject({ allowOverwrite: false });
    expect(sdk.put.mock.calls[0][2]).not.toHaveProperty("ifMatch");
    sdk.put.mockRejectedValue(new Error("Precondition failed"));
    await expect(s.write("monitor.json", {}, '"version-1"')).rejects.toMatchObject({ status: 409 });
  });
});
