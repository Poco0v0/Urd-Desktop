// 停止：先停这台电脑上的，连不连得上都有交代。「不要自动继续」只取消那一轮，服务器说停了才算取消。
import { chat, conv, fake, got, history, list, push, show } from "./mount";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { Chat } from "../../src/components/Chat";
import { SplitPane } from "../../src/components/SplitPane";
import { useC2 } from "../../src/store";
import type { ChatEvent } from "../../src/timeline";

const event = (session: string, kind: string, text = "") => chat({ t: "event", session, kind, text });
const HERE = "已在这台电脑上停下；连上服务器后会告诉它。";
const ONLY_HERE = "只在这台电脑上停下了，服务器还不知道。连上后如果还在工作，请再点一次停止。";
const UNSURE = "线路断了，刚才的停止可能没有送到。连上后请看一眼，还在进行的话再按一次。";
const cancel = page.getByRole("button", { name: "不要自动继续" });
const canceled = page.getByText("已取消，不会自动继续。");
const page1 = [[1, "user", "做一件长的事"]] as unknown as ChatEvent[];

beforeEach(async () => {
  await push("c2ly-usage", { me: "m1", cloud: true });
  await push("c2ly-status", "online");
  fake.sent.length = 0;
  await list(conv("a", "甲", { running: true }), conv("b", "乙", { running: true }));
});
afterEach(() => {
  for (const k of Object.keys(fake.on)) delete fake.on[k];
  useC2.setState({ splitSession: null });
});
const openChat = async () => {
  useC2.getState().open("a");
  await history("a", page1);
  await show(<Chat />);
};
/** 额度用完：服务器先说是哪一轮，再说几点接着做 */
const limited = async (session: string, turn?: string) => {
  if (turn) await event(session, "resume_turn", turn);
  await event(session, "resume_at", String(Math.floor(Date.now() / 1000) + 3600));
};

test("断着网点停止：这台电脑上的马上停，说明连上后会告诉服务器", async () => {
  const stopped: unknown[] = [];
  fake.on.stop_here = ({ session }) => {
    stopped.push(session);
    return { told: false, known: true };
  };
  await openChat();
  await push("c2ly-status", "offline");
  useC2.getState().stop();
  await expect.element(page.getByText(HERE)).toBeVisible();
  expect(stopped).toEqual(["a"]);
});

test("断着网、也不知道是哪一轮：说清楚服务器还不知道，要再点一次", async () => {
  fake.on.stop_here = () => ({ told: false, known: false });
  await openChat();
  useC2.getState().stop();
  await expect.element(page.getByText(ONLY_HERE)).toBeVisible();
});

test("连着的时候停止不多说话", async () => {
  await openChat();
  useC2.getState().stop();
  await expect.poll(() => got("chat_stop")).toHaveLength(1);
  await event("a", "status", "idle");
  await expect.element(page.getByText(HERE)).not.toBeInTheDocument();
  await expect.element(page.getByText(ONLY_HERE)).not.toBeInTheDocument();
});

test("断着网停了甲就切到乙：说明写在甲里", async () => {
  let answer: ((v: unknown) => void) | null = null;
  fake.on.stop_here = () => new Promise((ok) => (answer = ok));
  await openChat();
  useC2.getState().stop();
  await vi.waitFor(() => expect(answer).not.toBeNull());
  useC2.getState().open("b");
  await history("b", page1);
  answer!({ told: false, known: true });
  await expect.element(page.getByText(HERE)).not.toBeInTheDocument();
  useC2.getState().open("a");
  await history("a", page1);
  await expect.element(page.getByText(HERE)).toBeVisible();
});

test("不要自动继续：只取消那一轮，服务器说停了才写已取消", async () => {
  await openChat();
  await limited("a", "t7");
  await userEvent.click(cancel);
  await expect.poll(() => got("chat_stop")).toEqual([{ t: "chat_stop", session: "a", turn: "t7" }]);
  await expect.element(cancel).toBeDisabled();
  await chat({ t: "stopped", session: "a", turn: "t6" }); // 别的轮
  await chat({ t: "stopped", session: "b", turn: "t7" }); // 别的对话
  await expect.element(canceled).not.toBeInTheDocument();
  await chat({ t: "stopped", session: "a", turn: "t7" });
  await expect.element(canceled).toBeVisible();
  await expect.element(cancel).not.toBeInTheDocument();
});

test("取消的话还没得到答复就断线：不说已取消，能再按一次", async () => {
  await openChat();
  await limited("a", "t7");
  await userEvent.click(cancel);
  await expect.element(cancel).toBeDisabled();
  await push("c2ly-status", "offline");
  await expect.element(page.getByText(UNSURE)).toBeVisible();
  await expect.element(cancel).toBeEnabled();
  await expect.element(canceled).not.toBeInTheDocument();
});

test("服务器一直不答复：过一阵把按钮放回来", async () => {
  await openChat();
  await limited("a", "t7");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await userEvent.click(cancel);
    await vi.waitFor(() => expect(got("chat_stop")).toHaveLength(1), { timeout: 5000 });
    await vi.runOnlyPendingTimersAsync();
  } finally {
    vi.useRealTimers();
  }
  await expect.element(cancel).toBeEnabled();
  await expect.element(page.getByText(UNSURE)).toBeVisible();
});

test("服务器说停不了：写明原因，按钮放回来", async () => {
  await openChat();
  await limited("a", "t7");
  await userEvent.click(cancel);
  await expect.element(cancel).toBeDisabled();
  await event("a", "error", "the stop could not be saved; press Stop again");
  await expect.element(cancel).toBeEnabled();
  await expect.element(page.getByText(/没能停下/)).toBeVisible();
});

test("老服务器不说是哪一轮：照旧，发出去就算取消", async () => {
  await openChat();
  await limited("a");
  await userEvent.click(cancel);
  await expect.element(canceled).toBeVisible();
  expect(got("chat_stop")).toEqual([{ t: "chat_stop", session: "a", turn: "-" }]);
});

test("分屏里的那句也一样：取消的是分屏那个对话的那一轮", async () => {
  useC2.getState().open("a");
  await history("a", page1);
  useC2.getState().openSplit("b");
  await history("b", page1);
  await show(<SplitPane />);
  await limited("b", "t9");
  await userEvent.click(cancel);
  await expect.poll(() => got("chat_stop")).toEqual([{ t: "chat_stop", session: "b", turn: "t9" }]);
  await expect.element(cancel).toBeDisabled();
  await chat({ t: "stopped", session: "b", turn: "t9" });
  await expect.element(canceled).toBeVisible();
});
