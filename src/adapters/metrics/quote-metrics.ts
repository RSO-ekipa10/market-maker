// What the quote runs did, on the registry of the request metrics. The one label has a fixed set of values, never a
// market or a tenant, so the number of series does not grow with the data.

import { Counter } from "prom-client";
import type { Registry } from "prom-client";
import type { QuoteObserver } from "../../usecases/ports.js";
import type { QuoteOutcome } from "../../usecases/use-cases.js";

// A Record, so that the compiler fails when QuoteOutcome gets a kind that is not listed here.
const OUTCOMES: Record<QuoteOutcome["kind"] | "error", true> = {
  quoted: true,
  unchanged: true,
  stopped: true,
  not_ready: true,
  not_found: true,
  disabled: true,
  contended: true,
  refused: true,
  error: true,
};

export function createQuoteMetrics(registry: Registry): QuoteObserver {
  const runs = new Counter({
    name: "market_maker_quote_runs_total",
    help: "Quote runs of one market by how they ended; error is a run that threw.",
    labelNames: ["outcome"] as const,
    registers: [registry],
  });
  // Every outcome starts at 0, so that a rate over its first increase sees it.
  for (const outcome of Object.keys(OUTCOMES)) runs.inc({ outcome }, 0);
  const refusedPuts = new Counter({
    name: "market_maker_refused_puts_total",
    help: "Offer lists that trading refused (400, or 409 insufficient_holdings).",
    registers: [registry],
  });
  return {
    runEnded: (outcome) => {
      runs.inc({ outcome: outcome.kind });
      // Status 0 is a list the bot itself held back: trading never saw it.
      if (outcome.kind === "refused" && outcome.status > 0) refusedPuts.inc();
    },
  };
}
