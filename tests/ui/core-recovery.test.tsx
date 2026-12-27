import { fake, push, show } from "./mount";
import { afterEach, expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import { CoreBar } from "../../src/components/CoreConn";
import { connect, disconnect, initCore } from "../../src/core/conn";
import { PRIVACY_VERSION } from "../../src/core/privacy-text";

afterEach(() => {
  for (const cmd of ["is_running", "stop", "core_prepare", "start"]) delete fake.on[cmd];
  vi.restoreAllMocks();
});

test("连接任务异常退出后说明原因，点顶部的「连接」能重新连上", async () => {
  fake.prefs.privacy = PRIVACY_VERSION;
  const calls: string[] = [];
  fake.on.is_running = () => true;
  fake.on.stop = () => {
    calls.push("stop");
  };
  fake.on.core_prepare = () => {
    calls.push("prepare");
  };
  fake.on.start = () => {
    calls.push("start");
  };
  await initCore(() => {});
  await show(
    <div>
      <CoreBar />
    </div>,
  );
  await push("c2ly-status", "stopped|连接任务异常退出");
  await expect.element(page.getByText("连接任务异常退出")).toBeVisible();
  await page.getByRole("button", { name: "连接", exact: true }).click();
  await expect.poll(() => calls).toEqual(["prepare", "start"]);
  await push("c2ly-status", "online");
  await expect.element(page.getByRole("region", { name: "连接状态" })).not.toBeInTheDocument();
});

// 更新后第一次连接，macOS 会弹钥匙串窗口问能不能读登录密钥，没答之前连接停在这一步
test.for([
  { platform: "MacIntel", hint: true },
  { platform: "Win32", hint: false },
])("读登录密钥等了很久（$platform）：说清楚在等什么，答完就收起", async ({ platform, hint }, { onTestFinished }) => {
  onTestFinished(() => answer?.()); // 没答的话会占住后面用例的连接队列
  vi.spyOn(Navigator.prototype, "platform", "get").mockReturnValue(platform);
  fake.prefs.privacy = PRIVACY_VERSION;
  let answer: (() => void) | null = null;
  await initCore(() => {});
  await disconnect();
  fake.on.core_prepare = () => new Promise<void>((ok) => (answer = ok));
  await show(<CoreBar />);
  const why = page.getByText(/钥匙串窗口里点「始终允许」/);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let done: Promise<unknown>;
  try {
    done = connect(true);
    await vi.waitFor(() => expect(answer).not.toBeNull());
    await expect.element(page.getByText("正在连接…")).toBeVisible();
    await expect.element(why).not.toBeInTheDocument();
    await vi.runOnlyPendingTimersAsync();
  } finally {
    vi.useRealTimers();
  }
  if (hint) await expect.element(why).toBeVisible();
  else await expect.element(page.getByText("正在连接…")).toBeVisible();
  answer!();
  await done;
  await expect.element(why).not.toBeInTheDocument();
});

test("钥匙串点了「拒绝」：提示收起，写明没读到，能再连", async () => {
  vi.spyOn(Navigator.prototype, "platform", "get").mockReturnValue("MacIntel");
  fake.prefs.privacy = PRIVACY_VERSION;
  let refuse: ((e: string) => void) | null = null;
  await initCore(() => {});
  await disconnect();
  fake.on.core_prepare = () => new Promise<void>((_, bad) => (refuse = bad));
  await show(<CoreBar />);
  const why = page.getByText(/钥匙串窗口里点「始终允许」/);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let done: Promise<unknown>;
  try {
    done = connect(true);
    await vi.waitFor(() => expect(refuse).not.toBeNull());
    await vi.runOnlyPendingTimersAsync();
  } finally {
    vi.useRealTimers();
  }
  await expect.element(why).toBeVisible();
  refuse!("没有获得读取设备身份的权限");
  await done;
  await expect.element(page.getByText("没有获得读取设备身份的权限")).toBeVisible();
  await expect.element(why).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "连接", exact: true })).toBeEnabled();
});
