"use client";

import dynamic from "next/dynamic";

// The largest thing in the shell. Loaded after the page is up rather than as
// part of it, since most visits never open it. A failed download (no signal)
// renders nothing instead of taking the page down with it.
export const FinancesChat = dynamic(
  () => import("./finances-chat").then((m) => m.FinancesChat).catch(() => () => null),
  { ssr: false },
);
