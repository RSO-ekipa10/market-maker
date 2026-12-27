import { TradingContractViolation, TradingUnavailable } from "./errors.js";
import type { CallContext, Logger, OpenMarketsPage, QuotingSettingsSource, TradingClient } from "./ports.js";
import { LIST_PAGE_SIZE } from "./support.js";
import type { QuoteMarketUseCase, QuoteOutcome, RecheckInput, RecheckOpenMarketsUseCase, RecheckSummary } from "./use-cases.js";

export interface RecheckDeps {
  logger: Logger;
  /** One instance serves every caller, so its per-market queue keeps two runs of one market apart. */
  quote: QuoteMarketUseCase;
  /** Only the kill switch is read here, once at the start of a run. */
  settings: QuotingSettingsSource;
  /** Only the list call is used. */
  trading: TradingClient;
  /** Runs what a check does with the open markets it found as one trace; without it, untraced. */
  inTrace?: <T>(work: () => Promise<T>) => Promise<T>;
}

/** Positions in the list order, counted from 0 over all pages: the walk quotes `from` up to, but not including, `until`. */
interface Span {
  from: number;
  until: number;
}

/** A page of the list, or whatever the call for it threw. */
type Listed = { page: OpenMarketsPage } | { failure: unknown };

/** Where a walk through the list stopped: at its end, or earlier. */
type WalkEnd = "done" | "ended";

/** What one run carries from page to page. */
interface Run {
  input: RecheckInput;
  context: CallContext;
  summary: RecheckSummary;
  /**
   * Where the next run starts if trading ends this one: the position after the last market reached, or that market's own
   * position when its call never went out.
   */
  reached: number;
}

type Counter = "quoted" | "unchanged" | "stopped" | "notReady" | "notFound" | "contended" | "refused";

const COUNTER_OF: Record<Exclude<QuoteOutcome["kind"], "disabled">, Counter> = {
  quoted: "quoted",
  unchanged: "unchanged",
  stopped: "stopped",
  not_ready: "notReady",
  not_found: "notFound",
  contended: "contended",
  refused: "refused",
};

function blankSummary(): RecheckSummary {
  const none = { quoted: 0, unchanged: 0, stopped: 0, notReady: 0, notFound: 0, contended: 0, refused: 0 } satisfies Record<Counter, number>;
  return { completed: true, failure: null, disabled: false, markets: 0, failed: 0, ...none };
}

/** Names the error and its message, never the thrown value itself when it is not an Error. */
function describe(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : "something that is not an Error was thrown";
}

/**
 * The periodic check of the open markets (ADR-041). It lists every open market of every tenant, page by page, and runs a
 * quote run for each, one after the other. The bot keeps no state, so this is also how it catches up: a market that
 * opened before the bot started, offers priced on an older sequence, changed settings. No market stays unquoted longer
 * than the check interval. The first run after start is the start-up check.
 *
 * One market that fails never keeps the ones after it from being checked: a TradingUnavailable of the call or a
 * TradingContractViolation is counted and the walk goes on. The run ends early only when no later call can work (the list
 * call failed, or trading is unavailable as a whole: open circuit, no token, 401, 403) or on shutdown.
 *
 * After a run that trading ended, the next one starts at the market after the one reached, or at that market itself when
 * its call never went out (`sent === false`), so a market that was never tried is not passed over. It then wraps round to
 * the front of the list, so the markets before the failure get their turn too. The position (`resumeAt`) lives in memory
 * only; markets opening and closing between runs shift it, which costs at worst one extra read of a market.
 */
export class RecheckOpenMarkets implements RecheckOpenMarketsUseCase {
  /** Where the next run starts quoting; 0 after a run that reached the end of the list. */
  private resumeAt = 0;

  constructor(private readonly deps: RecheckDeps) {}

  async execute(input: RecheckInput): Promise<RecheckSummary> {
    const summary = blankSummary();
    if (!this.deps.settings.current().enabled) return { ...summary, disabled: true };

    const first = this.resumeAt;
    const run: Run = { input, context: { correlationId: input.correlationId }, summary, reached: first };
    if (input.shouldStop?.()) {
      this.endForShutdown(run);
      return summary;
    }
    // Listed ahead of the trace, so that a check that finds no open market leaves none.
    const opening = await this.listPage(run, null);
    const work = (): Promise<void> => this.walkAll(run, first, opening);
    if (this.deps.inTrace && "page" in opening && opening.page.items.length > 0) await this.deps.inTrace(work);
    else await work();
    return summary;
  }

  /** From the resume position to the end, then, if there is anything before it, the front of the list up to it. */
  private async walkAll(run: Run, first: number, opening: Listed): Promise<void> {
    if ((await this.walk(run, { from: first, until: Infinity }, opening)) === "ended") return;
    if (first > 0 && (await this.walk(run, { from: 0, until: first })) === "ended") return;
    this.resumeAt = 0;
  }

  /** One walk from the first page, quoting the positions of `span`. `opening` is that page if it has been listed already. */
  private async walk(run: Run, span: Span, opening?: Listed): Promise<WalkEnd> {
    let cursor: string | null = null;
    let position = 0;
    let ahead = opening;
    for (;;) {
      if (run.input.shouldStop?.()) return this.endForShutdown(run);
      const listed: Listed = ahead ?? (await this.listPage(run, cursor));
      ahead = undefined;
      if ("failure" in listed) return this.endForTrading(run, listed.failure);
      const { items, nextCursor }: OpenMarketsPage = listed.page;

      for (const market of items) {
        const at = position;
        position += 1;
        if (at < span.from) continue;
        if (run.input.shouldStop?.()) return this.endForShutdown(run);

        run.reached = at + 1;
        const result = await this.quoteOne(run, market, at);
        if (result === "ended") return "ended";
        if (result !== "failed") {
          if (result.kind === "disabled") {
            // Switched off while the run was going: no call may follow, not even the listing of the next page.
            run.summary.disabled = true;
            this.resumeAt = 0;
            return "ended";
          }
          run.summary[COUNTER_OF[result.kind]] += 1;
        }
        run.summary.markets += 1;
        // The wrapped walk stops listing once it is back at the position the run started from.
        if (position >= span.until) return "done";
      }
      if (nextCursor === null) return "done";
      cursor = nextCursor;
    }
  }

  /** Whatever the list call throws ends the run, so it comes back as a value instead of reaching the walk's own handling. */
  private async listPage(run: Run, cursor: string | null): Promise<Listed> {
    try {
      return { page: await this.deps.trading.listOpenMarkets({ cursor, limit: LIST_PAGE_SIZE }, run.context) };
    } catch (failure) {
      return { failure };
    }
  }

  /** One quote run. "failed" is a market that went wrong on its own; "ended" is trading failing as a whole. */
  private async quoteOne(run: Run, market: { marketId: string; tenantId: string; tradeSequence: number }, at: number): Promise<QuoteOutcome | "failed" | "ended"> {
    const { quote, logger } = this.deps;
    const { correlationId } = run.input;
    try {
      return await quote.execute({
        correlationId,
        marketId: market.marketId,
        trigger: "recheck",
        tenantId: market.tenantId,
        knownSequence: market.tradeSequence,
      });
    } catch (error) {
      if (error instanceof TradingUnavailable && error.scope === "service") {
        // Nothing went out for this market, so it is the next run's first one; otherwise a market behind a failing one
        // would be passed over each time the failing one opens the circuit.
        if (error.sent === false) run.reached = at;
        this.endForTrading(run, error);
        return "ended";
      }
      if (!(error instanceof TradingUnavailable || error instanceof TradingContractViolation)) throw error;
      run.summary.failed += 1;
      const fields = { correlationId, marketId: market.marketId, tenantId: market.tenantId, errorName: error.name, errorMessage: error.message };
      if (error instanceof TradingContractViolation) logger.error(fields, "Recheck of one market failed: trading answered outside its contract");
      else logger.warn(fields, "Recheck of one market failed: trading is unavailable for the call");
      return "failed";
    }
  }

  /** Shutdown: the position is not kept, the process is going away; the summary says why the run is short. */
  private endForShutdown(run: Run): WalkEnd {
    run.summary.completed = false;
    run.summary.failure = "stopped";
    return "ended";
  }

  /** The list call failed or trading is unavailable as a whole: the next run goes on after the market reached last. */
  private endForTrading(run: Run, error: unknown): WalkEnd {
    run.summary.completed = false;
    run.summary.failure = describe(error);
    this.resumeAt = run.reached;
    this.deps.logger.warn({ correlationId: run.input.correlationId, failure: run.summary.failure, resumeAt: this.resumeAt }, "Recheck ended early");
    return "ended";
  }
}
