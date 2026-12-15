import { api, post } from "./client";

export type ExchangeOwner = "all" | "player" | "bot";

export type ExchangeItem = {
  template_id: string;
  quality_level: number;
  display_name: string;
  category: string;
  tier: number | null;
  lowest_price: number;
  total_stock: number;
  npc_stock: number;
  listing_count: number;
  icon: string | null;
};

export type ExchangeItemsResponse = {
  rows: ExchangeItem[];
  totalCount: number;
  totalItems: number;
  categories: string[];
  capabilities: { exchange?: boolean } & Record<string, unknown>;
  reason?: string;
};

export type ExchangeListing = {
  order_id: string;
  template_id: string;
  owner_type: "player" | "bot";
  owner_name: string;
  price: number;
  stock: number;
  quality: number;
};

export type ExchangeListingsResponse = {
  rows: ExchangeListing[];
  capabilities: { exchange?: boolean } & Record<string, unknown>;
  reason?: string;
};

export type ExchangeConfig = {
  includeNpcBroker: boolean;
  botOwnerIds: string[];
  blacklistedOwnerIds: string[];
};

export type ExchangeTransactionParty = "all" | "player" | "bot" | "npc";
export type ExchangeTransactionInterval = { account: string; from: string; to: string };

export type ExchangeTransaction = {
  id: string;
  capturedAt: string;
  eventKind: "insert" | "update";
  orderId: string;
  sourceOrderId: string | null;
  originalOrderId: string | null;
  completionType: number;
  units: string;
  cumulativeUnits: string;
  templateId: string;
  displayName: string;
  category: string;
  icon: string | null;
  unitPrice: string;
  qualityLevel: number;
  durabilityCurrent: number | null;
  durabilityMaximum: number | null;
  ownerId: string | null;
  ownerName: string;
  partyType: Exclude<ExchangeTransactionParty, "all">;
  exchangeId: string | null;
};

export type ExchangeTransactionsResponse = {
  capabilities: { exchangeHistory?: boolean } & Record<string, unknown>;
  reason?: string;
  rows: ExchangeTransaction[];
  totalCount: number;
  summary: {
    events: number;
    units: string;
    solari: string;
    playerEvents?: number;
    botEvents?: number;
    npcEvents?: number;
    firstCapturedAt: string | null;
  };
  retentionDays: number;
};

export const exchangeApi = {
  items: (params: { q?: string; page?: number; pageSize?: number; sortColumn?: string; sortDirection?: "asc" | "desc"; owner?: ExchangeOwner; category?: string } = {}) => {
    const search = new URLSearchParams();
    if (params.q) search.set("q", params.q);
    if (params.page) search.set("page", String(params.page));
    if (params.pageSize) search.set("pageSize", String(params.pageSize));
    if (params.sortColumn) search.set("sortColumn", params.sortColumn);
    if (params.sortDirection) search.set("sortDirection", params.sortDirection);
    if (params.owner) search.set("owner", params.owner);
    if (params.category) search.set("category", params.category);
    const qs = search.toString();
    return api<ExchangeItemsResponse>(`/api/exchange/items${qs ? `?${qs}` : ""}`);
  },
  listings: (templateId: string, quality?: number | null, owner: ExchangeOwner = "all") => {
    const search = new URLSearchParams();
    search.set("templateId", templateId);
    if (quality !== null && quality !== undefined) search.set("quality", String(quality));
    if (owner) search.set("owner", owner);
    return api<ExchangeListingsResponse>(`/api/exchange/listings?${search.toString()}`);
  },
  stats: () => api<{ totalListings: number; botListings: number; playerListings: number; uniqueItems: number; capabilities: { exchange?: boolean }; reason?: string }>("/api/exchange/stats"),
  transactions: (params: { q?: string; page?: number; pageSize?: number; hours?: number; party?: ExchangeTransactionParty; exchangeId?: string; interval?: ExchangeTransactionInterval } = {}) => {
    const search = new URLSearchParams();
    if (params.q) search.set("q", params.q);
    if (params.page) search.set("page", String(params.page));
    if (params.pageSize) search.set("pageSize", String(params.pageSize));
    if (params.hours !== undefined) search.set("hours", String(params.hours));
    if (params.party && params.party !== "all") search.set("party", params.party);
    if (params.exchangeId) search.set("exchangeId", params.exchangeId);
    if (params.interval) {
      search.set("account", params.interval.account);
      search.set("from", params.interval.from);
      search.set("to", params.interval.to);
    }
    const qs = search.toString();
    return api<ExchangeTransactionsResponse>(`/api/exchange/transactions${qs ? `?${qs}` : ""}`);
  },
  getConfig: () => api<ExchangeConfig>("/api/exchange/config"),
  saveConfig: (config: ExchangeConfig) => post<ExchangeConfig>("/api/exchange/config", config)
};

export type ExcludedListingRow = {
  orderNumber: string;
  templateId: string;
  exchangeId: string;
  unitsListed: string;
  unitsRemaining: string;
  pricePerUnit: string;
  estimatedFee: string | null;
  status: "ready" | "refused";
  // Ready when no fee is refunded (a seller without a wallet blocks only the refund). Absent from an older server.
  readyWithoutRefund?: boolean;
  reason: string;
};

export type ExcludedListingsPreview = {
  supported: boolean;
  reason: string;
  exchangeId?: string;
  templateIds?: string[];
  exclusionSet?: { state: "ok" | "degraded" | "unavailable"; gameBuild: string; gameCount: number; note: string };
  fee?: { status: "known" | "unknown"; percent: string | null; source: string; reason: string; refundEnabled: boolean; note: string };
  cancelCode?: { verified: boolean; build: number | null };
  gameState?: { ready: boolean; reason: string };
  jobRunning?: boolean;
  limits?: { maxOrders: number; hardMaxOrders: number };
  rows: ExcludedListingRow[];
  totals: { ready: number; refused: number; unitsListed: string; unitsRemaining: string; estimatedFee: string };
  confirmationPhrase?: string;
  planHash: string;
  // The plan hash of each mode, so the refund tick needs no new request.
  planHashes?: { refund: string; withoutRefund: string };
};

export type ExcludedListingOutcome = ExcludedListingRow & { outcome: "done" | "skipped" | "failed" | "unknown" | "not-attempted"; fee?: string };

export type ExcludedListingsResult = {
  status: "done" | "partial" | "aborted" | "nothing";
  done: number;
  skipped: number;
  failed: number;
  unknown?: number;
  notAttempted: number;
  refused: number;
  creditedSolari: string;
  backup: { taken: boolean; name: string };
  ledgerFile: string;
  planHash: string;
  rows: ExcludedListingOutcome[];
  message: string;
  warnings?: string[];
};

export const excludedListingsApi = {
  preview: (params: { cancelWithoutFeeRefund?: boolean; refresh?: boolean } = {}) => {
    const query = [params.cancelWithoutFeeRefund ? "cancelWithoutFeeRefund=1" : "", params.refresh ? "refresh=1" : ""].filter(Boolean).join("&");
    return api<ExcludedListingsPreview>(`/api/exchange/excluded-listings${query ? `?${query}` : ""}`);
  },
  apply: (body: { confirmation: string; planHash: string; cancelWithoutFeeRefund: boolean; typedCount?: string }) => post<ExcludedListingsResult>("/api/exchange/excluded-listings/apply", body)
};
