# Excluded listings (Exchange)

The **Excluded** tab in the Exchange panel (shown when the Market Bot is available) finds
player listings of items the Exchange should never carry, shows exactly what a clean-up
would do, and cancels them on request. Nothing happens until an owner or admin previews the
list, types the confirmation phrase and presses the button.

The tab is a manual tool. It does not run on a schedule and it does not change what players
can list.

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

`GET /api/exchange/excluded-listings` writes nothing. For every selected order it shows the
seller as a 6-character hash (never a name or id), the item, units listed and remaining, the
per-unit price, the estimated listing fee, and either **ready** or **refused** with the reason.
It also shows totals, the fee percentage in force and where it was read from, and the plan hash
that apply must repeat.

An order is **refused** (listed, never touched) when it is partly sold, its item row is
missing, it has no expiry, its exchange is unknown, or the seller has no exchange wallet.

### The fee refund

The refund is the listing fee of the **current listing** only. The percentage is the game's
`sell_order_price_percentage_fee` server setting (default 2.0), read through the same
settings commands the Console already uses (Global, then Map, then Partition). The amount is
an **estimate**: price × units listed × percentage ÷ 100, rounded. If the setting cannot be
read, partitions disagree, or the value is not a number, the preview says **fee unknown** and
apply is refused unless **Cancel without fee refund** is ticked.

## Apply

`POST /api/exchange/excluded-listings/apply` needs the confirmation phrase
`CANCEL EXCLUDED LISTINGS` and the plan hash from a preview. It refuses when:

- the list changed since the preview (preview again);
- the Console is in mock mode;
- the game build has no verified cancel code (see below);
- a seed, buyback or unseed job is running (they share one lock with this tool);
- the exchange partitions are not ready (any stopped or starting, or none running);
- the fee is unknown and the no-refund box is not ticked;
- the number of orders is above the cap (default 50) and the count was not typed again;
  above the hard cap (1000) apply is always refused.

Then, in this order:

1. **Backup.** A database backup is taken first. There is no switch to skip it. If it fails,
   nothing is changed.
2. **One transaction per order.** The order row is locked (`FOR UPDATE SKIP LOCKED`, so an
   order a buyer is completing is skipped, not waited on), checked again, then cancelled with
   the game's own `dune_exchange_cancel_order` function. The purge time passed is always
   `999999999`, the Console's never-purge value, so the game never deletes the order or the
   item. The fee is credited to the seller's exchange wallet, a ledger line is written, and
   the transaction commits. If any step fails, that order rolls back.
3. The run stops on the first failure. Orders after it are reported as not attempted. Running
   it again is safe: finished orders are no longer selected.

### The cancel code

The game's cancel function takes a completion code that is a compiled game value with no
name table in the database. The Console keeps a table from **game world image build** to the
**verified** code. The table starts empty. While the installed build has no entry, apply is
refused with "cancel code not verified for this game build"; preview keeps working. An entry
is added only after the code is read from a real in-game cancel on that build.

## What a seller sees

Each seller finds the item under **Collected** in the Exchange screen and the fee refund under
**Take Solari**. Nothing is delivered to a backpack. Open exchange windows may need to be
reopened. The result panel repeats this.

## The way back: backup and ledger

- The backup is a normal Console database backup, tagged with the origin `exchange-sweep`.
  Its name is shown in the result.
- The ledger is a JSON-lines file under `runtime/generated/market-bot/` (mode 600). It holds
  the raw order and seller ids, the amounts and the outcome per order, with a "prepared" line
  written inside each transaction and a "committed" line after it. Raw ids appear only here;
  the UI and the API answers show hashed prefixes.
- There is **no "Restore from ledger" action** in the Console. Undoing a sweep is a manual
  operation from the backup and the ledger.

## Console policy versus game behaviour

Game behaviour (not controlled here): the cancel function, where the cancelled item goes, the
fee setting and its default, how the game rounds a fee.

Console policy (this feature): the exclusion set, the order cap and count re-type, the
partition-ready rule, the mandatory backup, the shared job lock, the ledger, the refusal rules
and the estimate label.

## Access

Both routes need the owner or admin tier (`exchange:sweep-read`, `exchange:sweep-write`). They
are interactive-only: no API key can be granted them, at any level. Apply is audited and
rate-limited.
