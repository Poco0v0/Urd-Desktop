// 服务器按消息编号说不收（refused），原因随后用 error 说：字还给写它的人，只还那一条，不再自动重发。
import { chat, conv, fake, got, history, list, push, show } from "./mount";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { Composer } from "../../src/components/Composer";
import { SplitPane } from "../../src/components/SplitPane";
import { useC2 } from "../../src/store";
import { useOutbox } from "../../src/cloud/send";
import { transport } from "../../src/bridge";
import type { ChatEvent } from "../../src/timeline";

const BUSY = "the server is busy (memory); try again in a moment";
const box = page.getByRole("combobox");
const event = (session: string, kind: string, text = "") => chat({ t: "event", session, kind, text });
const notes = () => useC2.getState().items.flatMap((x) => (x.k === "note" ? [x.text] : []));
const queued = () => useOutbox.getState().list.map((u) => u.typed);
const type = async (text: string) => {
  await userEvent.fill(box, text);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(got("chat_send").at(-1)?.text).toBe(text));
};
const idOf = (text: string) => got("chat_send").find((m) => m.text === text)!.id as string;
const inChat = async (session = "a") => {
  useC2.getState().open(session);
  await history(session, [[1, "user", "旧的一句"]] as unknown as ChatEvent[]);
  await show(<Composer />);
};

beforeEach(async () => {
  await push("c2ly-usage", { me: "m1", cloud: true });
  await list(conv("a"), conv("b"));
});
afterEach(async () => {
  for (const k of Object.keys(fake.on)) delete fake.on[k];
  useOutbox.setState({ list: [], returnNotes: {} });
  useC2.setState({ error: "", draftInsert: null, settingsTab: null, splitSession: null });
  if (box.query()) await userEvent.fill(box, "");
});

test("两条都在等，只有后一条被拒：还的是后一条，前一条照样等着", async () => {
  await inChat();
  await type("第一件事");
  await type("第二件事");
  for (const m of got("chat_send")) await event("", "accepted", m.id);
  await event("", "refused", idOf("第二件事"));
  await event("a", "error", BUSY);
  await expect.element(box).toHaveValue("第二件事");
  expect(queued()).toEqual(["第一件事"]);
  expect(notes().filter((x) => x.includes("服务器繁忙"))).toHaveLength(1);
});

test("还没说收到就被拒：字放回输入框，重连后不再自动发", async () => {
  await inChat();
  await type("别再发了");
  await event("", "refused", idOf("别再发了"));
  await event("a", "error", BUSY);
  await expect.element(box).toHaveValue("别再发了");
  await push("c2ly-status", "offline");
  await push("c2ly-status", "online");
  await type("后一句"); // 重连后照样能发，被拒的那条没有跟着再发
  expect(got("chat_send").map((m) => m.text)).toEqual(["别再发了", "后一句"]);
});

test("这一轮先停下、随后才说没发出去：字还在，原因里不再抄一遍原文", async () => {
  await inChat();
  await type("排着队的一句");
  await event("", "accepted", idOf("排着队的一句"));
  await event("a", "status", "idle");
  await event("", "refused", idOf("排着队的一句"));
  await event(
    "a",
    "error",
    "Your message was not sent (the conversation was stopped first); send it again if you still want it:\n排着队的一句",
  );
  await expect.element(box).toHaveValue("排着队的一句");
  const said = notes().filter((x) => x.includes("没有发出去"));
  expect(said).toEqual([expect.stringContaining("对话先被停止了")]);
  expect(said[0]).not.toContain("排着队的一句");
});

test("同时退回两条：两条的字都在输入框里", async () => {
  await inChat();
  await type("甲");
  await type("乙");
  const ids = [idOf("甲"), idOf("乙")];
  await Promise.all(ids.flatMap((id) => [event("", "refused", id), event("a", "error", BUSY)]));
  await expect.element(box).toHaveValue("甲\n\n乙");
});

test("被拒的是别处发的：不动这边正在等的，原因照样看得到", async () => {
  await inChat();
  await type("我的这句");
  await event("", "accepted", idOf("我的这句"));
  await event("", "refused", "phone-1");
  await event("a", "error", BUSY);
  await expect.poll(() => notes().join()).toContain("服务器繁忙");
  expect(queued()).toEqual(["我的这句"]);
  await expect.element(box).toHaveValue("");
});

test("只说了不收、没说原因：字也还回来", async () => {
  await inChat();
  await type("没有下文");
  await event("", "refused", idOf("没有下文"));
  await expect.element(box, { timeout: 5000 }).toHaveValue("没有下文");
  expect(queued()).toEqual([]);
  await expect.poll(() => notes().join()).toContain("服务器没有收下这条消息，文字已放回输入框");
});

test("原因来得很晚：不算到另一条已经收下的头上", async () => {
  await inChat();
  await type("收下的");
  await type("没收下的");
  await event("", "accepted", idOf("收下的"));
  await event("", "refused", idOf("没收下的"));
  await expect.element(box, { timeout: 5000 }).toHaveValue("没收下的"); // 等不到原因，先还了
  await event("a", "error", BUSY);
  await expect.poll(() => notes().join()).toContain("服务器繁忙");
  expect(queued()).toEqual(["收下的"]);
});

test("退回来时框里已经有字：写成提示，断线重连后原文还在", async () => {
  await inChat();
  await type("唯一的原文");
  await userEvent.fill(box, "新写的");
  await event("", "refused", idOf("唯一的原文"));
  await event("a", "error", BUSY);
  await expect.poll(() => notes().join()).toContain("请再发一次：\n唯一的原文");
  await push("c2ly-status", "offline");
  await push("c2ly-status", "online");
  await history("a", [[1, "user", "旧的一句"]] as unknown as ChatEvent[]);
  expect(notes().join()).toContain("请再发一次：\n唯一的原文");
  await expect.element(box).toHaveValue("新写的");
});

test("分屏里发的被拒：断线重连后原文还在；在那里发成下一条才收起", async () => {
  const old = [{ id: 1, at: 1, kind: "user", text: "旧的一句" }] as ChatEvent[];
  useC2.getState().open("a");
  await history("a", old);
  useC2.getState().openSplit("b");
  await history("b", old);
  await show(<SplitPane />);
  await useC2.getState().sendSplit("分屏的原文");
  await event("", "refused", idOf("分屏的原文"));
  await event("b", "error", BUSY);
  const kept = page.getByText(/请再发一次：\s*分屏的原文/);
  await expect.element(kept).toBeVisible();
  await push("c2ly-status", "offline");
  await push("c2ly-status", "online");
  await history("b", old);
  await expect.element(kept).toBeVisible();
  await useC2.getState().sendSplit("再发一次");
  await push("c2ly-status", "offline");
  await push("c2ly-status", "online");
  await history("b", old);
  await expect.element(kept).not.toBeInTheDocument();
});

test("说了不收就断线：字马上还回来，重连后的第一句报错不算它的原因", async () => {
  await inChat();
  await type("断在半路");
  await type("另一句");
  await event("", "accepted", idOf("另一句"));
  await event("", "refused", idOf("断在半路"));
  await push("c2ly-status", "offline");
  await push("c2ly-status", "online");
  await event("a", "error", BUSY); // 老服务器的说法：没有编号，算正在等的那条的
  await expect.poll(queued).toEqual([]);
  await expect.element(box).toHaveValue("断在半路");
  await expect.poll(() => notes().join()).toContain("请再发一次：\n另一句"); // 框里已经有字，写成提示
});

test("新对话建好后才说没发出去：字回到那个新对话的输入框", async () => {
  await show(<Composer home />);
  await type("开个新的");
  await event("", "accepted", idOf("开个新的"));
  await event("n1", "created", "开个新的");
  await expect.poll(() => useC2.getState().current).toBe("n1");
  await event("", "refused", idOf("开个新的"));
  await event(
    "n1",
    "error",
    "Your message was not sent (the assistant had ended first); send it again if you still want it:\n开个新的",
  );
  await expect.element(box).toHaveValue("开个新的");
});

test("定时任务被拒：任务拿到原因，主输入框不动", async () => {
  await inChat();
  const why: string[] = [];
  await useC2.getState().sendBackground(
    "每天早上看一眼",
    undefined,
    () => {},
    (x) => why.push(x),
  );
  await event("", "refused", idOf("每天早上看一眼"));
  await event("", "error", BUSY);
  expect(why).toEqual([expect.stringContaining("服务器繁忙")]);
  expect(useC2.getState().error).toBe("");
  await expect.element(box).toHaveValue("");
});

test("定时任务刚被拒，开着的对话正好报错：各是各的原因", async () => {
  await inChat();
  const why: string[] = [];
  await useC2.getState().sendBackground(
    "每天早上看一眼",
    undefined,
    () => {},
    (x) => why.push(x),
  );
  await event("", "refused", idOf("每天早上看一眼"));
  await event("a", "error", "the conversation could not be continued");
  await event("", "error", BUSY);
  expect(notes().join()).toContain("the conversation could not be continued");
  expect(why).toEqual([expect.stringContaining("服务器繁忙")]);
  expect(useC2.getState().error).toBe("");
});

test("新对话没建成，正开着设置页：字马上还回来，原因里不再抄一遍原文", async () => {
  await show(<Composer home />);
  await type("开个新的");
  await event("", "accepted", idOf("开个新的"));
  useC2.setState({ settingsTab: "cloud" });
  await event("", "refused", idOf("开个新的"));
  await event(
    "",
    "error",
    "Your message was not sent (it could not be saved); send it again if you still want it:\n开个新的",
  );
  await expect.element(box).toHaveValue("开个新的");
  expect(useC2.getState().error).toContain("没能保存");
  expect(useC2.getState().error).not.toContain("开个新的");
});

test("断着时停下了，重连后核心不肯再发：字马上还回来，不再挂着等", async () => {
  await inChat();
  await type("停掉的一句");
  await push("c2ly-status", "offline");
  fake.on.control = ({ msg }) => {
    if (msg.t === "chat_send") throw "this message was stopped";
    fake.sent.push(msg);
  };
  await push("c2ly-status", "online");
  await expect.element(box).toHaveValue("停掉的一句");
  expect(queued()).toEqual([]);
  await expect.poll(() => notes().join()).toContain("对话先被停止了");
  const { outbox } = (await transport.invoke("core_snapshot")) as { outbox: { typed: string }[] };
  expect(outbox.map((x) => x.typed)).not.toContain("停掉的一句"); // 刷新窗口也不会再冒出来
});
