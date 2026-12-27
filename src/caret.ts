// 光标滑动（DSH features/caret）：原生光标只有颜色能改、不能过渡，所以把它压成透明，
// 自己画一根，每次换位置用 80ms 滑过去。位置靠一个隐藏的镜像 div 量（同样字体、宽度、换行规则，
// 光标前的字 + 一个 span，span 的第一个矩形就是光标所在）。
// 镜像和输入框放在同一个容器里，宽度由样式撑（.caret-mirror），不用脚本量了再填：clientWidth 是取整的，
// 差不到 1px 也会让每行多放得下一个字，折几行光标就画偏几个字（Windows 125%、150% 缩放下宽度常带小数）。
// 量不出来、输入法正在组字、选中了一段：都交还原生光标，宁可不滑也不能没光标。
import { motionReduced } from "./motion";

const MIRRORED = [
  "direction",
  "font-family",
  "font-size",
  "font-size-adjust",
  "font-stretch",
  "font-style",
  "font-variant",
  "font-weight",
  "font-feature-settings",
  "font-variation-settings",
  "font-kerning",
  "letter-spacing",
  "word-spacing",
  "line-height",
  "text-align",
  "text-indent",
  "text-transform",
  "tab-size",
  "white-space",
  "word-break",
  "overflow-wrap",
  "hyphens",
  "padding-top",
  "padding-right",
  "padding-bottom",
  "padding-left",
];

/**
 * 给一个 textarea 接上画出来的光标。父元素要是定位容器，textarea 占满它的内容宽（.input-box 是）。
 * queue：程序改了值或光标（不发事件）以后叫一声；dispose：拆掉。
 */
export function attachCaret(ta: HTMLTextAreaElement) {
  const host = ta.parentElement;
  if (!host) return { queue: () => {}, dispose: () => {} };
  const bar = document.createElement("div");
  bar.className = "caret-bar";
  bar.setAttribute("aria-hidden", "true");
  host.appendChild(bar);
  let shown = false,
    queued = 0,
    composing = false,
    endKeyed = false;
  let cache = { key: "", spot: null as null | { dx: number; dy: number; h: number } };
  // 镜像一直留着，样式变了才重写，不用每次击键都重建
  const frame = document.createElement("div");
  frame.className = "caret-mirror";
  frame.setAttribute("aria-hidden", "true");
  const mirror = frame.appendChild(document.createElement("div"));
  const mark = document.createElement("span");
  host.appendChild(frame);
  const cs = getComputedStyle(ta); // 是活的，每次读都是现在的样式
  let styleKey = "";

  const release = () => {
    ta.classList.remove("caret-drawn");
    bar.classList.remove("on");
    shown = false;
  };

  /** 光标在镜像里的位置，单位是输入框的 CSS 像素；scale：屏幕坐标是它的几倍（页面缩放） */
  const measure = (scale: number) => {
    const at = ta.selectionEnd;
    // 字体会在尺寸不变时换掉（打 ! 变等宽），所以每次都比一遍
    const styles = MIRRORED.map((n) => cs.getPropertyValue(n));
    const nextStyle = styles.join("\u0000");
    if (nextStyle !== styleKey) {
      MIRRORED.forEach((n, i) => mirror.style.setProperty(n, styles[i]));
      styleKey = nextStyle;
    }
    // 输入框长到出滚动条时，镜像也留出同样一条。两个宽度都是取整的，差 1 不算
    const scrolls = ta.offsetWidth - ta.clientWidth > 1;
    mirror.style.overflowY = scrolls ? "scroll" : "hidden";
    const width = ta.getBoundingClientRect().width;
    const key = `${endKeyed}\u0000${at}\u0000${width}\u0000${scrolls}\u0000${ta.value}\u0000${styleKey}`;
    if (cache.key !== key) {
      mirror.textContent = ta.value.slice(0, at);
      mark.textContent = ta.value.slice(at) || "\u200b";
      mirror.appendChild(mark);
      const mr = mirror.getBoundingClientRect();
      let r: DOMRect | undefined = mark.getClientRects()[0];
      let edge = r?.left;
      // End 键停在软换行处：画在上一行末尾（WebKit 也是这样画）
      const before = mirror.firstChild;
      if (endKeyed && r && before instanceof Text && at > 0 && ta.value[at - 1] !== "\n") {
        const p = document.createRange();
        p.setStart(before, at - 1);
        p.setEnd(before, at);
        const rs = p.getClientRects(),
          last = rs[rs.length - 1];
        if (last && last.top < r.top - 1) {
          r = last;
          edge = last.right;
        }
      }
      const h = r && r.height > 0 ? r.height / scale : parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.4;
      cache = {
        key,
        spot: r && edge !== undefined ? { dx: (edge - mr.left) / scale, dy: (r.top - mr.top) / scale, h } : null,
      };
    }
    return cache.spot;
  };

  const sync = () => {
    queued = 0;
    const focused = document.activeElement === ta;
    if (!focused || composing || ta.disabled || ta.readOnly || motionReduced()) {
      release();
      return;
    }
    if (ta.selectionStart !== ta.selectionEnd) {
      bar.classList.remove("on");
      shown = false;
      return;
    }
    if (!ta.classList.contains("caret-drawn")) {
      // 接管前读原生光标颜色；auto 就跟字色
      const c = cs.caretColor === "auto" || cs.caretColor === "rgba(0, 0, 0, 0)" ? cs.color : cs.caretColor;
      bar.style.setProperty("--caret-color", c);
    }
    const tr = ta.getBoundingClientRect(),
      hr = host.getBoundingClientRect();
    // 除以带小数的宽度。offsetWidth 是取整的，一千行的草稿会累积差出一行
    const scale = tr.width / parseFloat(cs.width) || 1;
    const spot = measure(scale);
    if (!spot) {
      release();
      return;
    }
    const top = spot.dy - ta.scrollTop;
    // 滚出输入框的部分不画
    const t = Math.max(top, 0),
      b = Math.min(top + spot.h, ta.clientHeight);
    if (b - t < 1) {
      bar.classList.remove("on");
      shown = false;
      return;
    }
    const left = (tr.left - hr.left) / scale - host.clientLeft + host.scrollLeft + ta.clientLeft;
    const base = (tr.top - hr.top) / scale - host.clientTop + host.scrollTop + ta.clientTop;
    const x = Math.round(left + spot.dx - ta.scrollLeft);
    const y = Math.round(base + t);
    ta.classList.add("caret-drawn");
    const fresh = !shown;
    // 刚出现的那一帧直接到位，不从上次的地方滑过来
    if (fresh) bar.style.transitionProperty = "none";
    bar.style.transform = `translate(${x}px, ${y}px)`;
    bar.style.height = b - t + "px";
    if (fresh) {
      bar.classList.add("on");
      shown = true;
      requestAnimationFrame(() => {
        bar.style.transitionProperty = "";
      });
    }
    // 每次移动重开闪烁：别让人在暗的半拍里以为光标没跟上
    for (const a of bar.getAnimations())
      if (a instanceof CSSAnimation && a.animationName === "caret-blink") a.currentTime = 0;
  };

  const queue = () => {
    if (!queued) queued = requestAnimationFrame(sync);
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Shift" || e.key === "Control" || e.key === "Meta" || e.key === "Alt") return;
    endKeyed = e.key === "End" && !e.shiftKey;
  };
  const onInput = () => {
    endKeyed = false;
    queue();
  };
  const onDown = () => {
    endKeyed = false;
  };
  const onCompStart = () => {
    composing = true;
    release();
  };
  const onCompEnd = () => {
    composing = false;
    queue();
  };
  const ro = new ResizeObserver(queue);
  ro.observe(ta);
  ta.addEventListener("focus", queue);
  ta.addEventListener("blur", queue);
  ta.addEventListener("keydown", onKey);
  ta.addEventListener("input", onInput);
  ta.addEventListener("scroll", queue);
  ta.addEventListener("pointerdown", onDown);
  ta.addEventListener("compositionstart", onCompStart);
  ta.addEventListener("compositionend", onCompEnd);
  ta.addEventListener("keyup", queue);
  ta.addEventListener("click", queue);
  ta.addEventListener("selectionchange", queue);
  document.addEventListener("selectionchange", queue);
  // 主题、动效设置变了：data-* 在根节点上
  const mo = new MutationObserver(() => {
    release();
    queue();
  });
  mo.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-motion", "data-theme", "class", "style"],
  });
  queue();
  const dispose = () => {
    cancelAnimationFrame(queued);
    ro.disconnect();
    mo.disconnect();
    ta.removeEventListener("focus", queue);
    ta.removeEventListener("blur", queue);
    ta.removeEventListener("keydown", onKey);
    ta.removeEventListener("input", onInput);
    ta.removeEventListener("scroll", queue);
    ta.removeEventListener("pointerdown", onDown);
    ta.removeEventListener("compositionstart", onCompStart);
    ta.removeEventListener("compositionend", onCompEnd);
    ta.removeEventListener("keyup", queue);
    ta.removeEventListener("click", queue);
    ta.removeEventListener("selectionchange", queue);
    document.removeEventListener("selectionchange", queue);
    release();
    bar.remove();
    frame.remove();
  };
  return { queue, dispose };
}
