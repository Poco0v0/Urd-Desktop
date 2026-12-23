/** 本机记下的最近一次额度，按账号认：启动时先显示它，等核心的快照或新的推送来了再换。 */
const USAGE_KEY = "c2-refresh-usage";
export function saveUsageCache(active: string, usage: any) {
  try {
    if (Array.isArray(usage?.quota) && usage.quota.length)
      localStorage.setItem(USAGE_KEY, JSON.stringify({ active, at: Date.now(), usage }));
  } catch {
    /* */
  }
}
export function loadUsageCache(active: string): any {
  try {
    const c = JSON.parse(localStorage.getItem(USAGE_KEY) || "null");
    if (!c || c.active !== active || !c.usage) return null;
    return { ...c.usage, cachedAt: c.at };
  } catch {
    return null;
  }
}
const LS = "c2-refresh";
const readSaved = (): Record<string, any> => {
  try {
    return JSON.parse(localStorage.getItem(LS) || "{}");
  } catch {
    return {};
  }
};
export const saved = readSaved();
/** 写 c2-refresh 时先读最新存储再合并，不覆盖 ui-prefs.ts 写入的界面偏好键 */
export const save = (o: Record<string, unknown>) => {
  Object.assign(saved, o);
  try {
    localStorage.setItem(LS, JSON.stringify({ ...readSaved(), ...o }));
  } catch {
    /* */
  }
};
