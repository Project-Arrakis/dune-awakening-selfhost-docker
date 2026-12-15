# Excluded listings (Exchange)

The **Excluded** tab in the Exchange panel (shown to accounts that hold the sweep-read action:
owners and admins by default, and any custom tier whose policy allows `exchange:*`; see "Access") finds player listings of items the Exchange should never carry, shows exactly
what a clean-up would do, and cancels them on request. Nothing happens until an owner or admin
previews the list, types the confirmation phrase and presses the button.

The tab is a manual tool. It does not run on a schedule and it does not change what players
can list.

> **Gate: this tool has not been run against the game's real functions.** The cancel code table
> ships empty, so apply is refused on every game build. Before any cancel code is added, the
> cancel and a concurrent buy by a second player must be exercised with the game's REAL functions
> on a test server with an operator in the game, and the result read back from the game, including
> every `dune_exchange_*` row of the seller before and after the cancel: orders, sell orders,
> completed orders (any row that points back at the cancelled order), users (the wallet) and
> the items. The Console assumes the cancel writes nothing but the order's own completion, and
> rolls the order back if it does. Before that test, run `EXPLAIN` on the Console's footprint queries
> (`FOOTPRINT_DIGEST` and `WRITTEN_BY_THIS_TRANSACTION` in the service) on a realistically sized
> exchange, because they run while the seller's wallet row is locked. That test is arranged by the maintainers and is
> not part of this tool. Until then everything below that says
> what the game does with a cancel is the Console's expectation, checked by the Console after every
> cancel, not a verified fact. The tests of this repository use a stand-in for the game's cancel
> function; they prove the Console's own checks, not the game.

## What counts as an excluded listing

A listing is picked only when all of these hold:

- it is a **player** listing (not a Market Bot / NPC row);
- it is an open sell order (it has a sell-order row and no fulfilled-order row);
- its item is in the exclusion set.

The exclusion set (one shared function in the API) is:

- every item the game itself keeps off the Exchange (its list and grant ids) and the Console's own
  additions, from the shared Exchange exclusion reader (the same list the Market Bot follows),
- Processed Ice,
- Solaris Coin (these two are built in, so a missing or damaged list cannot open the hole).

If the game list is missing or damaged, the set shrinks to Processed Ice and Solaris Coin and the
preview says "Game list unavailable"; if only the file is damaged after a good read, the last good
list stays in force and the preview says so.

Glacial Ice is **not** in the set: it is a farmed resource.

The Market Bot's wider "unsafe template" list (NPC-only variants, story variants and similar) is not used: it is Market Bot
policy, the game lets a player list those, and cancelling real player listings of them would go beyond the game's own rule.

Anything else is never selected, whatever its price or age.

## Preview (dry run)

`GET /api/exchange/excluded-listings` writes nothing to the game database (the Console keeps an audit row of each call). For every selected order it shows the
order number, the item, units listed and remaining, the per-unit price, the estimated listing
fee, and either **ready** or **refused** with the reason. It shows no seller identifier of any
kind: not a name, not an id, not a hash of the id (a hash of a small whole number can be
reversed by trying every number). The seller ids are in the ledger file only. The preview also
shows totals, the fee percentage in force and where it was read from, and the plan hash that
apply must repeat.

The preview works out both modes (with and without the fee refund) in one answer, so ticking
**Cancel without fee refund** on the screen asks nothing again. The fee setting is read through one
settings process per partition, so the preview keeps that read for one minute per exchange (an
unreadable fee is never kept), and the preview route is rate limited like apply. **Apply always
reads the fee setting afresh.**

The plan hash covers every **ready** listing in full and only the numbers of the refused ones: a
refused listing that changes (a partly sold row sells one more unit) does not void the plan, because
it is never touched. A fee that cannot be read when apply runs is refused as "fee unknown", not as
"the list changed".

An order is **refused** (listed, never touched) when it is partly sold, its item row is
missing, it has no expiry, its exchange is unknown, or the seller has no exchange wallet.

Expired but still open listings are not treated specially. The order's expiry time is in the
game's own clock, which the Console cannot read, so it cannot tell an expired listing from a
live one. Such a listing is cancelled and refunded like any other, and the game's own expiry job
may be working on it at the same moment: that is the case the listing lock and the result checks
below are for (see "What is and is not guaranteed").

### The fee refund

The refund is the listing fee of the **current listing** only. The percentage is the game's
`sell_order_price_percentage_fee` server setting (default 2.0), read through the same
settings commands the Console already uses (Global, then Map, then Partition). The amount is
an **estimate**: price × units listed × percentage ÷ 100, rounded. If the setting cannot be
read, partitions disagree, the value is not a number, more than 64 partitions exist or the
read does not finish within 30 seconds in all, the preview says **fee unknown** and apply is
refused unless **Cancel without fee refund** is ticked.

## Apply

`POST /api/exchange/excluded-listings/apply` needs the confirmation phrase
`CANCEL EXCLUDED LISTINGS` and the plan hash from a preview. It refuses when:

- the list changed since the preview (preview again);
- the Console is in mock mode;
- the game build has no verified cancel code (see below);
- a seed, buyback or unseed job is running in this Console (they share one lock with this tool),
  or another sweep is running anywhere against the same database (a database-wide advisory lock,
  so a second Console process is refused too);
- a partition is **blocked** or **starting** (alive but not ready), or no partition is running and
  ready. Partitions that are offline or not assigned to a server do not block the sweep: nothing
  is running there to compete with it;
- the fee is unknown and the no-refund box is not ticked;
- the number of orders is above the cap (default 50) and the count was not typed again;
  above the hard cap (1000) apply is always refused (this screen cannot split a run).

Then, in this order:

1. **Ledger file.** The ledger file is created first (mode 600; a new folder is created mode 700, an
   existing folder such as the market-bot one keeps its mode, so the file's own mode is what protects
   it). Its entry in the folder is flushed to disk (best effort: a folder cannot be flushed on Windows). If it cannot be created, nothing is changed. The
   ledger is also written when the backup fails (the run is recorded as refused).
2. **Backup.** A database backup is taken. There is no switch to skip it. If it fails, nothing is changed.
3. **One transaction per order.** Each transaction waits at most 5 seconds for any lock and
   30 seconds for any statement (for the statements of these transactions the database pool's own,
   shorter client-side query timeout is replaced by one that is 5 seconds longer, so the server's 30
   seconds is what applies; beginning, committing and rolling back keep the pool default); an order
   that times out is rolled back whole and skipped. A connection that timed out on the client side is
   destroyed, never handed to the next caller, so the server rolls the order back when the connection
   closes. The seller's exchange wallet is locked and read too, **in both modes**. The whole
   listing is locked (the order, its sell order and its item row, `FOR UPDATE SKIP LOCKED`); if any of
   the three is held by something else the order is skipped as busy. The listing is checked again
   against the preview (including the order's revision number, when the game has one). The
   "prepared" ledger line (with the before state) is written and flushed to disk. Then the game's
   own `dune_exchange_cancel_order` function is called with the never-purge time `999999999`, so the game
   never deletes the order or the item. The Console then checks the game's result: the order has
   the never-purge time, there is **exactly one** completed row with the verified code, no sell
   order row is left, the item still exists with the same stack and template, and **the seller's
   wallet is exactly as it was before the cancel** (a cancel that credited or debited it would make the
   Console's own credit a double one), and **the cancel wrote nothing else in the exchange tables**: the
   rows that carry this transaction's own id (`xmin`) in the orders, sell-order, completed-order and
   wallet tables are only the order's own row and its own completed row (a cancel that paid the seller
   through a new order and completed row would otherwise pass every other check and double the credit),
   and the seller's other listings, their sell rows and items are unchanged. Other players listing,
   buying or expiring orders while the cancel runs is not counted against it, because only rows this
   transaction wrote are looked at; the transaction id is `txid_current()` cut to 32 bits. Rows written
   inside a subtransaction (a plpgsql block with an `EXCEPTION` part) carry another id and are only
   seen through the seller digests. A write by someone else's transaction to the seller's own other
   rows in the same moment still looks like the cancel's and rolls the order back; run it again. A wallet
   with no balance value (NULL) is skipped before anything is written. Any other result rolls the order
   back and stops the run. The fee is credited to the seller's exchange wallet, the "applied" ledger line is
   written, and the transaction commits; the "committed" line follows.
4. The run stops on the first failure. Orders after it are reported as not attempted. Running
   it again is safe: finished orders are no longer selected.

If the connection ends while the commit is under way, the Console cannot know whether the order
was cancelled. That order is reported and recorded as **unknown** (never as failed), the run stops,
and the operator must check the order in the game and in the fulfilled-orders table before running again.

### What is and is not guaranteed

- The Console locks the whole listing itself and checks the result of every cancel. It does **not**
  rely on how the game locks an order while a buyer completes it: that is not verified. The
  Console does not claim that an order a buyer is completing is always skipped; it claims that
  the rows it can lock are locked, that anything unexpected rolls that order back, and that every
  order commits or rolls back whole.
- The run lock is one per Console process (shared with the Market Bot's seed, buyback and unseed)
  plus the database-wide guard above. The guard is held by one idle transaction for the whole run
  and is released when it ends or the connection drops. Before every order the Console checks that
  the guard's connection is still alive; if it is not (a database that kills idle transactions, a
  pooler, the network), no further order is started, the orders already committed are reported as
  usual, and the result carries the warning "Guard lost during the run; a second sweep could have
  started", followed by the reason the database connection gave (the ledger line of the loss carries it
  too). The same warning appears when only the guard's final close fails after a complete run. A
  database connection of an order that dies (a Postgres restart, a terminated backend, a network drop)
  no longer ends the Console process: the order is reported failed (or unknown when the commit was under
  way), the connection is destroyed and the run stops, with the connection's own error as the reason. A
  commit that times out on the client side is ambiguous for every caller of the shared database helper
  (the operation may be reported as failed although the commit happened); that is not new, and the sweep
  reports it as unknown.

### The cancel code

The game's cancel function takes a completion code that is a compiled game value with no
name table in the database. The Console keeps a table from **game world image build** to the
**verified** code. The table starts empty. While the installed build has no entry, apply is
refused with "cancel code not verified for this game build"; preview keeps working. An entry
is added only after the code is read from a real in-game cancel on that build (see the gate above).

## What a seller sees

Expected, and to be checked in the game before the first real run: each seller finds the item under
**Collected** in the Exchange screen and the fee refund under **Take Solari**. Nothing is delivered to a backpack. Open exchange windows may need to be
reopened. The result panel repeats this.

## The way back: backup, ledger and what undoing means

- The backup is a normal Console database backup, tagged with the origin `exchange-sweep`.
  Its name is shown in the result. **Restoring it rolls back the whole game database to the moment
  of the backup**, not only the sweep: everything every player did since is lost.
- The ledger is a JSON-lines file under `runtime/generated/market-bot/` (the file is mode 600; every line is
  flushed to disk, and a line that failed half-way is cut off from the next one by a newline). It holds the raw
  order and seller ids, the amounts and the outcome per order, and who ran the sweep (user id, name
  and tier; never the login session id). Per order: "prepared" (before state, written and flushed
  before the cancel), "applied" (the result, written before the commit), then "committed",
  or "skipped", "failed" or "unknown". Raw ids appear only here.
- **"prepared" without "committed"** means the order may or may not have been cancelled: look at the
  fulfilled-orders table (and the Collected tab in the game) before doing anything.
- There is **no "Restore from ledger" action**. Rebuilding a listing from its ledger lines is not
  safe once the seller has collected the item: it would create the item a second time. Undoing a
  single order is a manual operation that starts with checking what the seller has already done.

## Console policy versus game behaviour

Game behaviour (not controlled here, and not verified until the gate above is passed): the cancel
function, where the cancelled item goes, how the game locks an order, the fee setting and its
default, how the game rounds a fee.

Console policy (this feature): the exclusion set, the order cap and count re-type, the
partition-ready rule, the mandatory backup, the job locks, the lock and statement time limits,
the result checks, the ledger, the refusal rules and the estimate label.

## Access

Both routes are interactive-only: no API key can be granted them, at any level
(`exchange:sweep-read`, `exchange:sweep-write`). Owner and admin hold them by default. Apply and the
preview are both audited and rate-limited (a rate-limited preview answers "Too many previews"). The default admin policy grants `exchange:*`, so admins hold both actions; a custom
tier policy that allows `exchange:*` (or `*`) gets them as well when it upgrades, because
policies match by pattern. Remove them from such a tier with an explicit deny.
