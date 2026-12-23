export const Delta = ({ added, removed }: { added: number; removed: number }) => (
  <span className="p-delta">
    {added > 0 && <b className="plus">+{added}</b>}
    {removed > 0 && <b className="minus">−{removed}</b>}
  </span>
);
export const DOUBT = "可能不是这一轮改的";
