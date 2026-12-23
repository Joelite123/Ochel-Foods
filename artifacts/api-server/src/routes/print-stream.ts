import { Router, type Request, type Response } from "express";
import { supabaseAdmin } from "../lib/supabase.js";

const router = Router();

async function waitForOrderItems(orderId: string) {
  const startedAt = Date.now();

  while (Date.now() - startedAt < 20_000) {
    const { data, error } = await supabaseAdmin
      .from("order_items")
      .select("*")
      .eq("order_id", orderId);

    if (error) {
      console.error("[print-stream] Failed to fetch order items:", error);
    } else if (data?.length) {
      return data;
    }

    const remaining = 20_000 - (Date.now() - startedAt);
    if (remaining <= 0) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(500, remaining)));
  }

  return [];
}

router.get("/print-stream", (req: Request, res: Response) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.flushHeaders();

  const sendEvent = (event: string, data: unknown) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  sendEvent("connected", { message: "Print stream ready" });

  const keepalive = setInterval(() => {
    res.write(": keepalive\n\n");
  }, 25000);

  const channelId = `print-stream-${Date.now()}-${Math.random().toString(36).slice(2)}`;

  const channel = supabaseAdmin
    .channel(channelId)
    .on(
      "postgres_changes",
      { event: "INSERT", schema: "public", table: "orders" },
      async (payload) => {
        const order = payload.new as Record<string, unknown>;
        const orderId = String(order["id"] ?? "");
        const items = await waitForOrderItems(orderId);
        sendEvent("order", { order, items });
      }
    )
    .subscribe((status, err) => {
      if (status === "SUBSCRIBED") {
        sendEvent("status", { connected: true });
      } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
        sendEvent("status", { connected: false, reason: status });
        if (err) console.error("[print-stream] channel error:", err);
      }
    });

  req.on("close", () => {
    clearInterval(keepalive);
    supabaseAdmin.removeChannel(channel).catch(() => {});
    res.end();
  });
});

export default router;
