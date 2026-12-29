/** Tools whose name said something else than they give, by the old name: a call under it still works. Only the new name is listed. */
export const RENAMED: Readonly<Record<string, string>> = {
  kbland_asking: "kbland_trades_detail",   // named after KB's address "preSalePrices", which answers with 실거래, not asking prices
};
