import { describe, test, expect, vi } from "vitest";
import { ImageManager } from "../src/image-manager";
import type { ServerToClientMessage } from "../src/ws-types";

/**
 * WP-C/L4: flushPendingImages эмитит assistant_end с РЕАЛЬНЫМ msgId стрима,
 * а не захардкоженным 0 — клиентская дедупликация по msgId не скашивается.
 */

function makeMgr(opts?: { getMsgId?: (ctxId: string, agentId: string) => number }) {
  const events: ServerToClientMessage[] = [];
  const appended: Array<{ ctxId: string; text: string }> = [];
  const mgr = new ImageManager({
    getCtxDir: () => "/tmp/ctx",
    storeAppendMessage: (ctxId, msg) => appended.push({ ctxId, text: msg.text }),
    emit: (m) => events.push(m),
    getMsgId: opts?.getMsgId,
  });
  return { mgr, events, appended };
}

describe("ImageManager.flushPendingImages (WP-C/L4)", () => {
  test("эмитит assistant_end с реальным msgId", () => {
    const { mgr, events, appended } = makeMgr({ getMsgId: () => 7 });
    mgr.addPendingImages("c1", "bot", ["![скриншот](/api/files?x=1)"]);
    mgr.flushPendingImages("c1", "bot");

    expect(appended).toHaveLength(1);
    const ev = events.find((e) => e.type === "assistant_end") as any;
    expect(ev).toBeDefined();
    expect(ev.msgId).toBe(7);
    expect(ev.text).toContain("![скриншот]");
  });

  test("без getMsgId — фолбэк 0 (обратная совместимость опций)", () => {
    const { mgr, events } = makeMgr();
    mgr.addPendingImages("c1", "bot", ["![x](/y)"]);
    mgr.flushPendingImages("c1", "bot");
    expect((events.find((e) => e.type === "assistant_end") as any)?.msgId).toBe(0);
  });

  test("без накопленных изображений — ничего не эмитится", () => {
    const { mgr, events, appended } = makeMgr({ getMsgId: () => 3 });
    mgr.flushPendingImages("c1", "bot");
    expect(events).toHaveLength(0);
    expect(appended).toHaveLength(0);
  });
});