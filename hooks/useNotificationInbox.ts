"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

export type InboxNotification = {
  id: string;
  type: string;
  title: string;
  message: string;
  isRead: boolean;
  createdAt: string;
  jobId: string | null;
  url?: string | null;
};

type Inbox = { notifications: InboxNotification[]; unreadCount: number };

/**
 * All inbox surfaces share server state. Explicit actions ("Mark all read",
 * per-item) confirm the write before clearing badges. `markSeen` (admin bell
 * on open) clears the badge optimistically for the given IDs only and rolls
 * back if the write fails.
 */
export function useNotificationInbox(portal: "admin" | "cleaner", enabled = true) {
  const qc = useQueryClient();
  const queryKey = ["notifications", portal];
  const endpoint = portal === "admin" ? "/api/notifications" : "/api/cleaner/notifications";
  const inbox = useQuery<Inbox>({
    queryKey,
    enabled,
    queryFn: async () => {
      const response = await fetch(endpoint);
      if (!response.ok) throw new Error("Could not load notifications. Please try again.");
      return response.json();
    },
    refetchInterval: portal === "admin" ? 60_000 : 30_000,
  });
  const markRead = useMutation({
    mutationFn: async (id?: string) => {
      const response = await fetch(id ? `${endpoint}/${id}/mark-read` : endpoint, {
        method: id ? "POST" : "PATCH",
      });
      if (!response.ok) throw new Error("Could not mark notifications read. Please try again.");
    },
    onSuccess: () => qc.invalidateQueries({ queryKey }),
  });
  const markSeen = useMutation({
    mutationFn: async (ids: string[]) => {
      // Only the admin endpoint accepts an ID list; the cleaner one would mark all.
      if (portal !== "admin") throw new Error("Marking seen items is admin-only.");
      const response = await fetch(endpoint, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids }),
      });
      if (!response.ok) throw new Error("Could not mark notifications read. Please try again.");
    },
    onMutate: async (ids) => {
      // Stop an in-flight refetch from overwriting the optimistic state with stale rows.
      await qc.cancelQueries({ queryKey });
      const previous = qc.getQueryData<Inbox>(queryKey);
      if (previous) {
        const seen = new Set(ids);
        const cleared = previous.notifications.filter((n) => seen.has(n.id) && !n.isRead).length;
        qc.setQueryData<Inbox>(queryKey, {
          notifications: previous.notifications.map((n) => (seen.has(n.id) ? { ...n, isRead: true } : n)),
          unreadCount: Math.max(0, previous.unreadCount - cleared),
        });
      }
      return { previous };
    },
    onError: (_error, _ids, context) => {
      if (context?.previous) qc.setQueryData(queryKey, context.previous);
    },
    onSettled: () => qc.invalidateQueries({ queryKey }),
  });
  return { ...inbox, markRead, markSeen };
}
