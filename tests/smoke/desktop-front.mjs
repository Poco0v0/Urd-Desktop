// 逐步批准鼠标键盘：在 Urd 里点「允许」以后，这一步要落在原来那个窗口上，不能被 Urd 自己盖住。只有 macOS。
// 跑法：node tests/smoke/desktop-front.mjs <coretest 程序>。会真的切换窗口、点击和打字（几秒，只碰自己开的测试窗口），
// 跑的时候别动鼠标键盘；启动它的程序（终端或 Urd）要有辅助功能权限。所以不进 pnpm verify。
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { boot, box, click, js, pid, run, sees, server, until } from "./harness.mjs";

const APP = "urd-front-target";
const exe = join(box, APP),
  state = join(box, "target.json");
execFileSync("swiftc", ["-o", exe, fileURLToPath(new URL("desktop-front.swift", import.meta.url))]);
const target = () => JSON.parse(readFileSync(state, "utf8"));
/** 系统眼里现在最前面的程序 */
const front = () => {
  const asn = execFileSync("lsappinfo", ["front"], { encoding: "utf8" }).trim();
  return Number(/"pid"=(\d+)/.exec(execFileSync("lsappinfo", ["info", "-only", "pid", asn], { encoding: "utf8" }))[1]);
};

let s, fixture;
const tests = [
  [
    "准备：Urd 在线，测试窗口在最前面",
    async () => {
      s = await server("A");
      // 从访达启动时没有语言设置，照那样启动
      await boot("front", s, {}, { env: { LANG: "", LC_ALL: "", LC_CTYPE: "" } });
      fixture = spawn(exe, [state], { stdio: "ignore" });
      await until("测试窗口到最前面", () => target().active && front() === fixture.pid);
    },
  ],
  [
    "打字：点允许后落在测试窗口里",
    async () => {
      const reply = await approve("desktop_type", { text: "Urd 测试 abc" });
      assert.equal(reply.error ?? null, null);
      await holds({ text: "Urd 测试 abc" });
    },
  ],
  [
    "按编号点按钮：点允许后点得到",
    async () => {
      const read = await s.call("desktop_read", { app: APP, find: "测试按钮" });
      const ref = Number(/\[(\d+)\] button "测试按钮"/.exec(JSON.stringify(read.result).replaceAll('\\"', '"'))?.[1]);
      const reply = await approve("desktop_click", { ref });
      assert.equal(reply.error ?? null, null);
      await holds({ clicks: 1 });
    },
  ],
  [
    "剪贴板：中文写得进、读得出",
    async () => {
      const saved = join(box, "clipboard.plist");
      clipboard("save", saved);
      try {
        const text = "剪贴板 abc 😀";
        const wrote = await approve("desktop_clipboard", { text });
        assert.equal(wrote.error ?? null, null);
        assert.equal(clipboard("text"), text);
        const read = await approve("desktop_clipboard", {});
        assert.equal(read.result?.text, text);
      } finally {
        clipboard("restore", saved);
      }
    },
  ],
  [
    "弹出确认时用户正看着 Urd：仍落在它后面那个窗口；按完快捷键接着能打字",
    async () => {
      await urdFront();
      const reply = await approve("desktop_key", { keys: "cmd+j" });
      assert.equal(reply.error ?? null, null);
      // 核心按完 ⌘J 没有松开 ⌘，不替它松开，下面这行字就进不去
      const typed = await approve("desktop_type", { text: "换掉" });
      assert.equal(typed.error ?? null, null);
      await holds({ text: "换掉" });
    },
  ],
  [
    "批准前用户切到了同一个程序的另一个窗口：不打进那个窗口，让核心拒绝",
    async () => {
      const reply = await approve("desktop_type", { text: "不该出现" }, "允许", async () => {
        fixture.kill("SIGUSR1");
        await until("另一个窗口到最前面", () => target().otherKey);
      });
      assert.match(reply.error?.message ?? "没有拒绝", /not for you to operate/);
      await holds({ text: "换掉", other: "" });
    },
  ],
  [
    "拒绝：窗口不动，Urd 还在最前面",
    async () => {
      const reply = await approve("desktop_type", { text: "不该出现" }, "拒绝");
      assert.match(reply.error.message, /declined/);
      assert.equal(front(), pid());
      assert.equal(target().text, "换掉");
    },
  ],
  [
    // 放最后：这以后都不再问
    "10 分钟内都允许：后面几步不再问，也落在测试窗口里",
    async () => {
      const first = await approve("desktop_type", { text: "第一步" }, "10 分钟内都允许");
      assert.equal(first.error ?? null, null);
      const reply = s.call("desktop_type", { text: "第二步" }, "", { access: "full" });
      const early = await Promise.race([reply, sees(/Claude 想要操作鼠标键盘/)]);
      assert.notEqual(early, true, "又问了一次");
      assert.equal(early.error ?? null, null);
      await holds({ other: "第一步第二步" });
      fixture.kill();
      await once(fixture, "exit");
    },
  ],
];

/** 直接问系统剪贴板，不经过 pbcopy / pbpaste：text 读文字；save、restore 把用户原来的内容连同各种格式存起来、放回去 */
function clipboard(action, file = "") {
  const script = `ObjC.import("AppKit");
    function run([action, file]) {
      const board = $.NSPasteboard.generalPasteboard;
      if (action === "text") return ObjC.unwrap(board.stringForType($.NSPasteboardTypeString)) ?? "";
      if (action === "save") {
        const all = $.NSMutableDictionary.dictionary;
        for (const type of ObjC.unwrap(board.types) ?? []) {
          const data = board.dataForType(type);
          if (!data.isNil()) all.setObjectForKey(data, type);
        }
        if (!all.writeToFileAtomically(file, true)) throw new Error("剪贴板没存下来");
        return;
      }
      const all = $.NSDictionary.dictionaryWithContentsOfFile(file);
      board.clearContents;
      for (const type of ObjC.unwrap(all.allKeys)) board.setDataForType(all.objectForKey(type), type);
    }`;
  return execFileSync("osascript", ["-l", "JavaScript", "-e", script, action, file], { encoding: "utf8" }).trimEnd();
}
/** 测试窗口最后变成这样；等不到就报它现在的样子 */
async function holds(want) {
  await until("测试窗口的内容", () => Object.entries(want).every(([k, v]) => target()[k] === v), 3000).catch(() => {});
  assert.deepEqual({ ...target(), ...want }, target());
}
async function urdFront() {
  await js("await app.focusMain(); return true");
  await until("Urd 到最前面", () => front() === pid());
}
/** 发一步鼠标键盘操作，像用户那样切到 Urd 点按钮，等这一步的结果 */
async function approve(tool, args, button = "允许", meanwhile = async () => {}) {
  const reply = s.call(tool, args, "", { access: "full" });
  const early = await Promise.race([reply, sees(/Claude 想要操作鼠标键盘/)]);
  assert.equal(early, true, `没问就有了结果：${JSON.stringify(early)}`);
  await meanwhile();
  await urdFront();
  await click(button);
  return await reply;
}

process.on("exit", () => fixture?.kill());
await run("desktop-front", tests, { chain: true });
