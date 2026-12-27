// 停止一个对话，和「不要自动继续」（只取消那一轮）。
import { control, isCoreMode, transport } from "../bridge";
import type { Timeline } from "../timeline";

/** 取消发出去以后最多等多久答复（照官方 0.1.68） */
const ANSWER_MS = 20_000;
/** 断了的线一时看不出来，写进去的会丢：停止发出去这么久之内断线，就不知道送到没有（照官方） */
const UNSURE_MS = 60_000;
const HERE = "已在这台电脑上停下；连上服务器后会告诉它。";
const ONLY_HERE = "只在这台电脑上停下了，服务器还不知道。连上后如果还在工作，请再点一次停止。";
const UNSURE = "线路断了，刚才的停止可能没有送到。连上后请看一眼，还在进行的话再按一次。";

interface Hooks {
  account(): string;
  /** keep：断着时写的，重连重画后还要看得到 */
  note(session: string, text: string, tone?: "err" | "warn", keep?: boolean): void;
  /** 开着这个对话的时间线里，说这一轮会自动继续的那句 */
  mark(session: string, turn: string, state: { asking: boolean; canceled?: boolean }): void;
}
interface Cancel {
  session: string;
  turn: string;
  account: string;
  /** 0 是不等了。那条也留着：答复迟到时照样算取消成功 */
  timer: number;
  done?: boolean;
}

interface Stop {
  session: string;
  account: string;
  at: number;
  /** 发出去了，但不知道停的是哪一轮：断线后核心不会补说 */
  told?: boolean;
  /** 还没等到这台电脑回话，线就断了 */
  cut?: boolean;
}

export function createStops({ account, note, mark }: Hooks) {
  let cancels: Cancel[] = [];
  let sent: Stop[] = [];
  const settle = (c: Cancel) => {
    clearTimeout(c.timer);
    c.timer = 0;
    mark(c.session, c.turn, { asking: false });
  };
  const unsure = (lost: { session: string; account: string }[]) => {
    const mine = lost.filter((x) => x.account === account());
    for (const session of new Set(mine.map((x) => x.session))) note(session, UNSURE, "warn", true);
  };
  return {
    /** 先停这台电脑上的，连不连得上都停；断着时知道是哪一轮的，核心连上后会补说 */
    async stop(session: string) {
      if (!isCoreMode) {
        await control({ t: "chat_stop", session }).catch(() => {});
        return;
      }
      const one: Stop = { session, account: account(), at: Date.now() };
      sent.push(one);
      const said = await transport
        .invoke<{ told: boolean; known: boolean }>("stop_here", { session })
        .catch(() => null);
      const unclear = said?.told && !said.known && sent.includes(one);
      if (unclear && !one.cut) {
        one.told = true;
        return;
      }
      sent = sent.filter((x) => x !== one);
      if (unclear) unsure([one]);
      else if (said && !said.told && account() === one.account)
        note(session, said.known ? HERE : ONLY_HERE, undefined, !said.known);
    },
    /** 这个对话停下了：停止见效了 */
    onIdle(session: string) {
      sent = sent.filter((x) => x.session !== session);
    },
    /** 发出去不算取消，等服务器说停了（onStopped）才算 */
    async cancel(session: string, turn: string) {
      cancels = cancels.filter((c) => c.session !== session || c.turn !== turn);
      const late = () => {
        settle(c);
        unsure([c]);
      };
      const c: Cancel = { session, turn, account: account(), timer: window.setTimeout(late, ANSWER_MS) };
      cancels.push(c);
      mark(session, turn, { asking: true });
      try {
        await control({ t: "chat_stop", session, turn });
      } catch (e) {
        if (!c.timer) return; // 断线时已经说过了
        settle(c);
        throw e;
      }
    },
    onStopped(session: string, turn: string) {
      const c = cancels.find((x) => x.session === session && x.turn === turn);
      if (!c) return;
      settle(c);
      c.done = true;
      mark(session, turn, { asking: false, canceled: true });
    },
    /** 时间线重画了：服务器的记录里没有取消办到哪了 */
    restore(timeline: Pick<Timeline, "session" | "markResume">) {
      for (const c of cancels)
        if (c.session === timeline.session && (c.timer || c.done))
          timeline.markResume(c.turn, { asking: !c.done, canceled: c.done });
    },
    /** 这句报错说的是停止没办成（原因照常写进对话）：按钮放回来 */
    onRefused(session: string, text: string) {
      if (!/^(the stop could not be |it was stopped, but the stop could not be |a stop names )/.test(text))
        return false;
      for (const c of cancels) if (c.timer && c.session === session) settle(c);
      return true;
    },
    /** 断线了：还没答复的不知道送到没有 */
    cut() {
      const asked = cancels.filter((c) => c.timer),
        stopped = sent.filter((x) => x.told && Date.now() - x.at < UNSURE_MS);
      asked.forEach(settle);
      sent = sent.filter((x) => !x.told).map((x) => Object.assign(x, { cut: true }));
      unsure([...asked, ...stopped]);
    },
  };
}
