import { api } from "./client";
import { giveRequest } from "./give";

export const worldDataApi = {
  storage: () => api<{ rows: Record<string, unknown>[]; capabilities: Record<string, unknown>; reason?: string }>("/api/storage"),
  storageItems: (id: string) => api<{ rows: Record<string, unknown>[]; capabilities: Record<string, unknown>; reason?: string }>(`/api/storage/${encodeURIComponent(id)}/items`),
  // The container is named by its actor id; `expect` (placeable or vehicle) makes the server refuse, before anything is written, a
  // target of the other kind (fork issue #1734).
  storageGiveItem: (id: string, body: { itemName: string; quantity: number; confirmation: string }, expect?: "placeable" | "vehicle") =>
    giveRequest<{ supported: boolean; result?: Record<string, unknown>; reason?: string }>({ mode: "give", target: { type: "storage", actorId: id, ...(expect ? { expect } : {}) }, items: [{ itemName: body.itemName, quantity: body.quantity }], confirmation: body.confirmation }),
  storageFillItem: (id: string, body: { itemName: string; quantity: number; confirmation: string }, expect?: "placeable" | "vehicle") =>
    giveRequest<{ supported: boolean; result?: Record<string, unknown>; reason?: string }>({ mode: "fill", target: { type: "storage", actorId: id, ...(expect ? { expect } : {}) }, items: [{ itemName: body.itemName, quantity: body.quantity }], confirmation: body.confirmation }),
  storageExportUrl: (id: string) => `/api/storage/${encodeURIComponent(id)}/export`
};
