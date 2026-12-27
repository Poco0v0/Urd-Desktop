// 停止一个对话，和「不要自动继续」（只取消那一轮）。
import { control, isCoreMode, transport } from "../bridge";

/** 取消发出去以后最多等多久答复（照官方 0.1.68） */
const ANSWER_MS = 20_000;
const HERE = "已在这台电脑上停下；连上服务器后会告诉它。";
const ONLY_HERE = "只在这台电脑上停下了，服务器还不知道。连上后如果还在工作，请再点一次停止。";
const UNSURE = "线路断了，刚才的停止可能没有送到。连上后请看一眼，还在进行的话再按一次。";

interface Hooks {
  account(): string;
  note(session: string, text: string, tone?: "err" | "warn"): void;
  /** 开着这个对话的时间线里，说这一轮会自动继续的那句 */
  mark(session: string, turn: string, state: { asking: boolean; canceled?: boolean }): void;
}
interface Cancel {
  session: string;
  turn: string;
  account: string;
  /** 0 是不等了。那条也留着：答复迟到时照样算取消成功 */
  timer: number;
}

export function createStops({ account, note, mark }: Hooks) {
  let cancels: Cancel[] = [];
  const settle = (c: Cancel) => {
    clearTimeout(c.timer);
    c.timer = 0;
    mark(c.session, c.turn, { asking: false });
  };
  const lost = (c: Cancel) => {
    settle(c);
    if (c.account === account()) note(c.session, UNSURE, "warn");
  };
  return {
    /** 先停这台电脑上的，连不连得上都停；断着时知道是哪一轮的，核心连上后会补说 */
    async stop(session: string) {
      if (!isCoreMode) {
        await control({ t: "chat_stop", session }).catch(() => {});
        return;
      }
      const from = account();
      const said = await transport
        .invoke<{ told: boolean; known: boolean }>("stop_here", { session })
        .catch(() => null);
      if (said && !said.told && account() === from) note(session, said.known ? HERE : ONLY_HERE);
    },
    /** 发出去不算取消，等服务器说停了（onStopped）才算 */
    async cancel(session: string, turn: string) {
      cancels = cancels.filter((c) => c.session !== session || c.turn !== turn);
      const c: Cancel = { session, turn, account: account(), timer: window.setTimeout(() => lost(c), ANSWER_MS) };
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
      cancels = cancels.filter((x) => x !== c);
      mark(session, turn, { asking: false, canceled: true });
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
      for (const c of cancels) if (c.timer) lost(c);
    },
  };
}
