// 画出来的光标和真正的插入点要在同一个地方：用鼠标点画出来的那根，落点就该是现在的插入点。
import { conv, history, list, show } from "./mount";
import { beforeEach, expect, test } from "vitest";
import { page, userEvent } from "vitest/browser";
import App from "../../src/App";
import { Composer } from "../../src/components/Composer";
import { useC2 } from "../../src/store";
import { applyTheme, loadTheme } from "../../src/theme";
import { seal, stats, text, user } from "../unit/events";

const input = page.getByRole("combobox");
const box = () => input.element() as HTMLTextAreaElement;
const zoomTo = (zoom: number) => applyTheme({ ...loadTheme(), zoom }, false, false);

const bar = () => document.querySelector<HTMLElement>(".caret-bar.on");
const frame = () => new Promise((r) => requestAnimationFrame(r));
/** 等光标画好、滑到位。光标在下一帧才画，机器慢时一帧能拖很久，只看位置停没停会读到旧的 */
async function caretStill() {
  await frame();
  await frame();
  await expect.poll(bar, { message: "光标画出来了" }).toBeTruthy();
  const sliding = () =>
    bar()
      ?.getAnimations()
      .filter((a) => a instanceof CSSTransition) ?? [];
  while (sliding().length) await Promise.allSettled(sliding().map((a) => a.finished));
}
/** 点画出来的光标正中，返回落点 */
async function clickCaret() {
  await caretStill();
  const b = bar()!.getBoundingClientRect(),
    t = box().getBoundingClientRect();
  await userEvent.click(input, { position: { x: b.left + b.width / 2 - t.left, y: b.top + b.height / 2 - t.top } });
  return box().selectionStart;
}

/** 一次放进一整段草稿。fill 逐行插入，两千行在 CI 上要 9 秒，慢的是浏览器，不是输入框 */
function putDraft(text: string) {
  const el = box();
  el.focus();
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, text);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
async function pasteImage() {
  const files = new DataTransfer();
  files.items.add(new File([Uint8Array.from(atob(PNG), (c) => c.charCodeAt(0))], "a.png", { type: "image/png" }));
  const paste = new ClipboardEvent("paste", { clipboardData: files, bubbles: true, cancelable: true });
  input.first().element().dispatchEvent(paste);
  await expect.poll(() => document.querySelector(".thumb img")).toBeTruthy();
}

// 草稿按对话存，每条用自己的对话，不然上一条打的字还在
let id = "";
let n = 0;
beforeEach(async () => {
  id = `caret-${n++}`;
  await list(conv(id, "甲"));
  useC2.getState().open(id);
});

// Windows 上 125%、150% 的系统缩放，宽度常常带小数。取整后量光标的那份每行多放得下一个字，折几行就差几个字
test.each([
  ["折几行", 1, "中".repeat(160)],
  ["折几行，页面放大到 110%", 1.1, "中".repeat(160)],
  ["长到出滚动条", 1, "中".repeat(900)],
  ["两千行", 1, "中\n".repeat(2000)],
])("输入框宽度带小数，%s：光标画在真正的插入点上", async (_, zoom, draft) => {
  zoomTo(zoom);
  const host = await show(<Composer />);
  putDraft(draft);
  await expect.element(input).toHaveValue(draft);
  const size = parseFloat(getComputedStyle(box()).fontSize);
  const scrollbar = box().offsetWidth - box().clientWidth;
  const width = () => box().getBoundingClientRect().width / zoom;
  // 一行差一点点放不下 24 个字
  const want = 24 * size - 0.4 + scrollbar;
  host.style.width = `${600 + want - (width() - (host.getBoundingClientRect().width / zoom - 600))}px`;
  await expect.poll(() => Math.abs(width() - want)).toBeLessThan(0.1);
  // 要用键盘上有的字：打「中」走的是 insertText，WebKit 不会跟着滚到光标处，光标在看不见的地方就不画
  await userEvent.keyboard("{End}a");
  expect(await clickCaret()).toBe(draft.length + 1);
});

test("打 ! 换成等宽字体后，光标跟着新字体的字宽走", async () => {
  zoomTo(1);
  await show(<Composer />);
  await userEvent.click(input);
  await userEvent.keyboard("!iiiiiiiiiiiiiiiiiiii");
  expect(await clickCaret()).toBe(21);
});

test("打了 ! 再贴图，字体换回来，光标跟着回来", async () => {
  zoomTo(1);
  await show(<Composer />);
  await userEvent.click(input);
  await userEvent.keyboard("!iiiiiiiiiiiiiiiiiiii");
  box().setSelectionRange(10, 10); // 放在中间：停在末尾的话，点到右边空白也算末尾，看不出画偏
  await caretStill();
  await pasteImage();
  expect(await clickCaret()).toBe(10);
});

test.each([
  ["没搜就取消", ""],
  ["搜了几个字再取消", "abc"],
])("Ctrl+R 搜历史，%s：接着打的字都在原来的地方", async (_, query) => {
  zoomTo(1);
  await show(<Composer />);
  await userEvent.fill(input, "甲乙丙丁");
  box().setSelectionRange(1, 1);
  await userEvent.keyboard("{Control>}r{/Control}");
  await expect.element(input).toHaveAttribute("aria-expanded", "true");
  if (query) await userEvent.keyboard(query);
  await userEvent.keyboard("{Escape}");
  await expect.element(input).toHaveAttribute("aria-expanded", "false");
  await expect.element(input).toHaveValue("甲乙丙丁");
  await userEvent.keyboard("X");
  await userEvent.keyboard("Y");
  await expect.element(input).toHaveValue("甲XY乙丙丁");
});

test("Ctrl+R 搜历史再取消：往回选中的一段还能接着往回扩", async () => {
  zoomTo(1);
  await show(<Composer />);
  await userEvent.fill(input, "甲乙丙丁");
  box().setSelectionRange(1, 3, "backward");
  await userEvent.keyboard("{Control>}r{/Control}q{Escape}");
  await expect.element(input).toHaveValue("甲乙丙丁");
  await userEvent.keyboard("{Shift>}{ArrowLeft}{/Shift}X");
  await expect.element(input).toHaveValue("X丁");
});

test.each([
  ["只有字", false],
  ["还贴了图", true],
])("最小的窗口、页面放大到 125%、草稿很长，%s：输入框下面那排按钮还在窗口里", async (_, image) => {
  const { innerWidth: w, innerHeight: h } = window;
  await page.viewport(720, 480);
  try {
    zoomTo(1.25);
    const host = await show(<App />, false);
    host.style.cssText = ""; // 和真的页面一样由样式表给高度
    await history(id, seal([user("问"), text("答"), stats()]));
    if (image) {
      await pasteImage();
    }
    await userEvent.fill(input.first(), Array.from({ length: 30 }, (_, i) => `第 ${i} 行`).join("\n"));
    const rects = (css: string) => [...document.querySelectorAll(css)].map((el) => el.getBoundingClientRect());
    const total = () => rects(".dock .stats-line")[0]; // 最下面那行统计
    await expect.poll(() => total().bottom).toBeLessThanOrEqual(innerHeight);
    // 按钮折成两行，也不压到下面的统计
    const buttons = rects(".dock .bar-left > button, .dock .bar-right > button");
    expect(buttons.length).toBeGreaterThan(3);
    expect(Math.max(...buttons.map((r) => r.bottom))).toBeLessThanOrEqual(total().top);
    expect(input.first().element().clientHeight).toBeGreaterThan(40); // 还看得见一行以上的字
  } finally {
    await page.viewport(w, h);
  }
});
