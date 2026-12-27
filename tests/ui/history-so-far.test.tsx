// 打开、重连正在回答的对话：服务器把还没存下的半截回答（so_far）跟着最近一页给来，接着推的字续在后面。
import { chat, conv, got, history, list, push, show } from "./mount";
import { afterEach, beforeEach, expect, test } from "vitest";
import { Chat } from "../../src/components/Chat";
import { SplitPane } from "../../src/components/SplitPane";
import { useC2 } from "../../src/store";
import type { ChatEvent } from "../../src/timeline";

type SoFar = { text?: string; thinking?: string };
const state = () => useC2.getState();
const event = (session: string, kind: string, text = "") => chat({ t: "event", session, kind, text });
const rec = (id: number, kind: string, text = "") => ({ id, at: 1000 + id, kind, text }) as ChatEvent;
const asked = [rec(1, "user", "写一首长诗")];
/** 服务器回的最近一页 */
const live = (session: string, events: ChatEvent[], soFar?: SoFar, more = false) =>
  chat({ t: "history", session, events, more, before: null, live: true, so_far: soFar ?? null });
const answers = () => state().items.flatMap((x) => (x.k === "ai" ? [x.text] : []));
const thoughts = () =>
  state().items.flatMap((x) => (x.k === "steps" ? x.steps.flatMap((s) => (s.k === "think" ? [s.text] : [])) : []));
const onScreen = (sel: string) => [...document.querySelectorAll(`${sel} .m.ai`)].map((x) => x.textContent!.trim());

let n = 0;
let id = "",
  other = "";
beforeEach(async () => {
  [id, other] = [`half-${++n}`, `other-${n}`];
  await push("c2ly-usage", { me: "m1", cloud: true });
  await push("c2ly-status", "online");
  await list(conv(id, "甲", { running: true }), conv(other, "乙", { running: true }));
});
afterEach(() => useC2.setState({ splitSession: null }));

test("打开正在回答的对话：前半段马上看得到，后面的字续上，不重复不缺字", async () => {
  state().open(id);
  await show(<Chat />);
  await expect.poll(() => got("chat_history").at(-1)).toMatchObject({ session: id, live: true });
  await event(id, "delta", "窗前"); // 这一页回来之前就推来的，页里已经有了
  await live(id, asked, { text: "窗前明月" });
  await expect.poll(() => onScreen(".chat")).toEqual(["窗前明月"]);
  await event(id, "delta", "光，");
  await event(id, "delta", "疑是地上霜");
  await expect.poll(() => onScreen(".chat")).toEqual(["窗前明月光，疑是地上霜"]);
  await event(id, "text", "窗前明月光，疑是地上霜。");
  expect(answers()).toEqual(["窗前明月光，疑是地上霜。"]);
});

test("接连断两次，存下的记录没变：每次回来都看到服务器写到的地方", async () => {
  state().open(id);
  await live(id, asked, { text: "一二" });
  await push("c2ly-status", "offline");
  await push("c2ly-status", "online");
  await live(id, asked, { text: "一二三四" });
  expect(answers()).toEqual(["一二三四"]);
  await push("c2ly-status", "offline");
  await push("c2ly-status", "online");
  await live(id, asked, { text: "一二三四五六" });
  expect(answers()).toEqual(["一二三四五六"]);
});

test("切走再切回来：缓存的记录和服务器一样，半截回答照样画上；列表还没说在回答也一样", async () => {
  state().open(id);
  await live(id, asked, { text: "甲写到这" });
  state().open(other);
  await live(id, asked, { text: "甲晚到的页" }); // 已经切走了
  await live(other, asked, { text: "乙写到这" });
  expect(answers()).toEqual(["乙写到这"]);
  await list(conv(id, "甲"), conv(other, "乙"));
  state().open(id);
  await live(id, asked, { text: "甲写到这，又写了些" });
  expect(answers()).toEqual(["甲写到这，又写了些"]);
  expect(state().sessions.find((c) => c.id === id)?.running).toBe(true);
  await event(id, "delta", "，还在写");
  await event(id, "status", "idle");
  expect(answers()).toEqual(["甲写到这，又写了些，还在写"]);
  expect(state().items.at(-1)).toMatchObject({ k: "ai", streaming: false });
});

test("只有思考的时候打开：思考看得到，后面的思考接在同一步，回答另起", async () => {
  state().open(id);
  await live(id, asked, { thinking: "先想" });
  expect(thoughts()).toEqual(["先想"]);
  await event(id, "thinking_delta", "韵脚");
  await event(id, "thinking", "先想韵脚");
  await event(id, "delta", "床前");
  await event(id, "text", "床前明月光");
  expect(thoughts()).toEqual(["先想韵脚"]);
  expect(answers()).toEqual(["床前明月光"]);
});

test("思考和回答都写了一半：各归各的，不混进正文", async () => {
  state().open(id);
  await live(id, asked, { thinking: "想好了", text: "床前" });
  await event(id, "delta", "明月光");
  // 没存下的才在半截回答里：这段思考的定稿在正文之后才来，补在原来那一步上
  await event(id, "thinking", "想好了。");
  await event(id, "text", "床前明月光");
  await event(id, "thinking_delta", "再想想");
  await event(id, "stats", "{}");
  expect(thoughts()).toEqual(["想好了。", "再想想"]);
  expect(answers()).toEqual(["床前明月光"]);
});

test("往前翻过一页再重连：半截回答在最后，前面的记录还在", async () => {
  const older = [rec(1, "user", "头一句"), rec(2, "text", "头一答")];
  const latest = [rec(3, "user", "写一首长诗")];
  state().open(id);
  await live(id, latest, { text: "一" }, true);
  state().loadOlder();
  await expect.poll(() => got("chat_history").at(-1)).toMatchObject({ before: 3, live: true });
  await chat({ t: "history", session: id, before: 3, events: older, more: false, live: true });
  expect(answers()).toEqual(["头一答", "一"]);
  await push("c2ly-status", "offline");
  await push("c2ly-status", "online");
  await live(id, latest, { text: "一二" }, true);
  expect(answers()).toEqual(["头一答", "一二"]);
  await event(id, "delta", "三");
  await event(id, "text", "一二三");
  expect(answers()).toEqual(["头一答", "一二三"]);
});

test("左右两栏是同一个对话：两栏都有半截回答，各接各的", async () => {
  state().open(id);
  state().openSplit(id);
  await show(
    <div style={{ display: "flex", height: "100%" }}>
      <div className="left" style={{ flex: 1, display: "flex" }}>
        <Chat />
      </div>
      <div className="right" style={{ flex: 1, display: "flex" }}>
        <SplitPane />
      </div>
    </div>,
  );
  await live(id, asked, { text: "共用的" });
  await event(id, "delta", "半句");
  await expect.poll(() => onScreen(".left")).toEqual(["共用的半句"]);
  await expect.poll(() => onScreen(".right")).toEqual(["共用的半句"]);
});

test("导出没收完就重新打开：晚到的导出页不盖掉正在看的", async () => {
  const all = [rec(1, "user", "很早的话"), rec(2, "text", "很早的回答"), rec(3, "user", "写一首长诗")];
  state().open(id);
  await live(id, all.slice(2), { text: "前半" }, true);
  void state().exportChat("copy");
  await expect.poll(() => got("chat_export").filter((m) => m.session === id)).toHaveLength(1);
  await chat({ t: "history", session: id, events: all.slice(2), more: true });
  state().open(other);
  await live(other, asked);
  state().open(id);
  await live(id, all.slice(2), { text: "前半句" }, true);
  await chat({ t: "history", session: id, events: all.slice(0, 2), more: false }); // 导出的最后一页
  expect(answers()).toEqual(["前半句"]);
  await event(id, "delta", "，后半句");
  await event(id, "text", "前半句，后半句");
  expect(answers()).toEqual(["前半句，后半句"]);
});

test("正在导出时重连、打开的那一页不算进导出", async () => {
  state().open(id);
  await live(id, asked, { text: "前半" });
  const digest = state().fetchSessionDigest(id);
  await expect.poll(() => got("chat_export").filter((m) => m.session === id)).toHaveLength(1);
  await live(id, asked, { text: "前半句" }); // 补发、交接也会要一页，回来时和导出交叉
  expect(answers()).toEqual(["前半句"]);
  await chat({ t: "history", session: id, events: [rec(9, "user", "导出里的话")], more: false });
  const text = await digest;
  expect(text).toContain("导出里的话");
  expect(text).not.toContain("写一首长诗");
});

test("服务器还没存下的整段（编号 0）看得到；存下以后只有一份", async () => {
  state().open(id);
  await live(id, [...asked, rec(0, "text", "第一段")], { text: "第二段写到" });
  expect(answers()).toEqual(["第一段", "第二段写到"]);
  state().open(other);
  await live(other, asked);
  state().open(id);
  await live(id, [...asked, rec(2, "text", "第一段")], { text: "第二段写到这" });
  expect(answers()).toEqual(["第一段", "第二段写到这"]);
});

test("老服务器没有半截回答：记录照常，读完就不再转圈，定稿只有一份", async () => {
  await push("c2ly-status", "offline"); // 重连上的是没升级的那台
  await push("c2ly-status", "online");
  state().open(id);
  await history(id, asked);
  expect(state().loading).toBe(false);
  await event(id, "delta", "后半");
  await event(id, "text", "前半后半");
  expect(answers()).toEqual(["前半后半"]);
});
