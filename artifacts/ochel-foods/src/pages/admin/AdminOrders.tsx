import { useEffect, useState, useCallback, useRef } from "react";
import {
  Search, RefreshCw, Eye, X, Download, Printer, Filter, Plus,
  ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, Calendar,
} from "lucide-react";
import { supabase, DBOrder, DBOrderTimeline } from "@/lib/supabase";
import { getRewardSettings } from "@/lib/rewardSettingsCache";
import { formatPrice } from "@/data/menuData";
import { toast } from "sonner";
import { useNotifications } from "@/contexts/NotificationContext";
import ManualOrderModal from "@/components/ui/ManualOrderModal";

const STATUSES = [
  { value: "unpaid",           label: "Unpaid",           color: "bg-yellow-100 text-yellow-700" },
  { value: "pending",          label: "Pending",          color: "bg-amber-100 text-amber-700" },
  { value: "confirmed",        label: "Confirmed",        color: "bg-blue-100 text-blue-700" },
  { value: "preparing",        label: "Preparing",        color: "bg-orange-100 text-orange-700" },
  { value: "out_for_delivery", label: "Out for Delivery", color: "bg-purple-100 text-purple-700" },
  { value: "delivered",        label: "Delivered",        color: "bg-green-100 text-green-700" },
  { value: "cancelled",        label: "Cancelled",        color: "bg-gray-100 text-gray-500" },
];

const colorMap = Object.fromEntries(STATUSES.map((s) => [s.value, s.color]));
const labelMap = Object.fromEntries(STATUSES.map((s) => [s.value, s.label]));

type DeliveryZoneRef = { label: string; price: number } | null;

type OrderWithItems = DBOrder & {
  delivery_zones?: DeliveryZoneRef;
  order_items?: Array<{
    id: string; product_name: string; size: string | null;
    quantity: number; price: number;
    extras: Array<{ name: string; quantity: number; price: number }> | null;
    note: string | null;
  }>;
};

function normalizePhone(phone?: string | null): string {
  if (!phone) return "";
  const digits = phone.replace(/\D/g, "");
  if (digits.startsWith("234") && digits.length === 13) {
    return "0" + digits.slice(3);
  }
  return digits;
}

async function processReferralReward(orderId: string) {
  // Fetch the order fresh from the DB — do not rely on stale React state passed
  // from the caller, which may not reflect the latest data.
  const { data: order, error: orderFetchErr } = await supabase
    .from("orders")
    .select("id, user_id, customer_phone, customer_email")
    .eq("id", orderId)
    .maybeSingle();

  if (orderFetchErr || !order) {
    console.error("[processReferralReward] Could not fetch order:", orderFetchErr, { orderId });
    return;
  }
  if (!order.user_id) {
    console.info("[processReferralReward] Order has no user_id (guest order) — skipping.", { orderId });
    return;
  }

  // Find signup-time pending referral for this user
  const { data: pendingRef, error: pendingRefErr } = await supabase
    .from("referrals")
    .select("*")
    .eq("referred_id", order.user_id)
    .eq("status", "pending")
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle();

  if (pendingRefErr) {
    console.error("[processReferralReward] Error querying pending referral:", pendingRefErr, { orderId, userId: order.user_id });
    return;
  }
  if (!pendingRef) {
    console.info("[processReferralReward] No pending referral found for user — not a referred customer.", { orderId, userId: order.user_id });
    return;
  }

  // Look up the referral code row.
  // NOTE: Do NOT use an embedded `profiles(...)` join here — referral_codes.user_id
  // references auth.users(id), not profiles(id) directly, so PostgREST cannot
  // resolve that join and silently returns null for the whole row.
  // Fetch the referrer's profile in a separate query instead.
  const { data: refCode, error: refCodeErr } = await supabase
    .from("referral_codes")
    .select("id, user_id, code, total_referrals, total_earned")
    .eq("code", pendingRef.code)
    .maybeSingle();

  if (refCodeErr || !refCode) {
    console.error("[processReferralReward] Could not find referral_codes row for code:", pendingRef.code, refCodeErr, { orderId });
    return;
  }

  const { data: referrerProfile, error: profileErr } = await supabase
    .from("profiles")
    .select("id, email, phone, referral_wallet_balance")
    .eq("id", refCode.user_id)
    .maybeSingle();

  if (profileErr) {
    console.warn("[processReferralReward] Could not fetch referrer profile (anti-abuse checks will be ID-only):", profileErr);
  }

  // 1. Anti-abuse: Self-referral check (User ID, Phone, Email)
  const isSelfUserId = Boolean(order.user_id && order.user_id === refCode.user_id);
  const isSelfPhone = Boolean(
    order.customer_phone &&
    referrerProfile?.phone &&
    normalizePhone(order.customer_phone) === normalizePhone(referrerProfile.phone)
  );
  const isSelfEmail = Boolean(
    order.customer_email &&
    referrerProfile?.email &&
    order.customer_email.trim().toLowerCase() === referrerProfile.email.trim().toLowerCase()
  );

  if (isSelfUserId || isSelfPhone || isSelfEmail) {
    console.warn("[processReferralReward] Self-referral blocked:", { isSelfUserId, isSelfPhone, isSelfEmail, code: pendingRef.code, orderId });
    await supabase.from("referral_abuse_log").insert({
      user_id: order.user_id ?? null,
      code: pendingRef.code,
      phone: order.customer_phone,
      reason: `Self-referral blocked at confirmation (id=${isSelfUserId}, phone=${isSelfPhone}, email=${isSelfEmail})`,
    });
    await supabase.from("referrals").update({
      status: "rejected",
      notes: "Self-referral attempt (matched user, phone, or email)",
    }).eq("id", pendingRef.id);
    return;
  }

  // 2. Anti-abuse: Stop cross-code exploit (customer already rewarded under any code)
  const refFilters: string[] = [];
  if (order.user_id) refFilters.push(`referred_id.eq.${order.user_id}`);
  if (order.customer_phone) refFilters.push(`referred_phone.eq.${normalizePhone(order.customer_phone)}`);

  if (refFilters.length > 0) {
    const { data: existing } = await supabase
      .from("referrals")
      .select("id")
      .eq("status", "rewarded")
      .or(refFilters.join(","));

    if (existing && existing.length > 0) {
      console.warn("[processReferralReward] Customer already rewarded under a prior code — rejecting.", { code: pendingRef.code, orderId });
      await supabase.from("referral_abuse_log").insert({
        user_id: order.user_id ?? null,
        code: pendingRef.code,
        phone: order.customer_phone,
        reason: "Duplicate referral reward attempt (customer already rewarded)",
      });
      await supabase.from("referrals").update({
        status: "rejected",
        notes: "Duplicate referral reward attempt (customer already rewarded)",
      }).eq("id", pendingRef.id);
      return;
    }
  }

  // 3. Anti-abuse: First-time customers only
  const orderFilters: string[] = [];
  if (order.user_id) orderFilters.push(`user_id.eq.${order.user_id}`);
  if (order.customer_phone) orderFilters.push(`customer_phone.eq.${normalizePhone(order.customer_phone)}`);

  if (orderFilters.length > 0) {
    const { data: priorOrders } = await supabase
      .from("orders")
      .select("id")
      .in("status", ["pending", "confirmed", "preparing", "out_for_delivery", "delivered"])
      .neq("id", orderId)
      .or(orderFilters.join(","));

    if (priorOrders && priorOrders.length > 0) {
      console.warn("[processReferralReward] Not a first-time customer — rejecting referral.", { code: pendingRef.code, orderId, priorOrderCount: priorOrders.length });
      await supabase.from("referral_abuse_log").insert({
        user_id: order.user_id ?? null,
        code: pendingRef.code,
        phone: order.customer_phone,
        reason: "Not a first-time customer (has prior confirmed or delivered order)",
      });
      await supabase.from("referrals").update({
        status: "rejected",
        notes: "Not a first-time customer (has prior confirmed or delivered order)",
      }).eq("id", pendingRef.id);
      return;
    }
  }

  // 4. Locked-in reward amount from signup time
  const rewardAmount = Number(pendingRef.reward_amount) || 2000;
  const settings = await getRewardSettings();
  const expiryDays = settings?.expiry_days ?? 60;
  const expiresAt = expiryDays > 0
    ? new Date(Date.now() + expiryDays * 24 * 60 * 60 * 1000).toISOString()
    : null;

  // 5. Update referral record pending → rewarded
  const { error: refUpdateErr } = await supabase.from("referrals").update({
    status: "rewarded",
    order_id: orderId,
    rewarded_at: new Date().toISOString(),
    notes: "Confirmed first order reward granted",
  }).eq("id", pendingRef.id);

  if (refUpdateErr) {
    console.error("[processReferralReward] Failed to update referral status to rewarded:", refUpdateErr, { referralId: pendingRef.id });
    return;
  }

  // 6. Issue reward to referrer's wallet
  const { error: rewardInsertErr } = await supabase.from("user_rewards").insert({
    user_id: refCode.user_id,
    reward_type: "cash_credit",
    amount: rewardAmount,
    balance: rewardAmount,
    description: `Referral reward — friend used code ${pendingRef.code}`,
    source: "referral",
    expires_at: expiresAt,
    is_used: false,
  });

  if (rewardInsertErr) {
    console.error("[processReferralReward] Failed to insert user_rewards row:", rewardInsertErr, { referrerId: refCode.user_id, rewardAmount });
    // Attempt to roll back the referral status update so it can be retried
    await supabase.from("referrals").update({ status: "pending", notes: "Reward insert failed — reset to pending for retry" }).eq("id", pendingRef.id);
    return;
  }

  // 7. Update referrer's wallet balance in profile
  const currentBalance = Number(referrerProfile?.referral_wallet_balance ?? 0);
  const { error: profileUpdateErr } = await supabase.from("profiles").update({
    referral_wallet_balance: currentBalance + rewardAmount,
  }).eq("id", refCode.user_id);

  if (profileUpdateErr) {
    console.error("[processReferralReward] Failed to update referral_wallet_balance on profile:", profileUpdateErr, { referrerId: refCode.user_id });
  }

  // 8. Update referral code stats
  const { error: statsErr } = await supabase.from("referral_codes").update({
    total_referrals: refCode.total_referrals + 1,
    total_earned: Number(refCode.total_earned) + rewardAmount,
  }).eq("id", refCode.id);

  if (statsErr) {
    console.warn("[processReferralReward] Failed to update referral_codes stats (non-fatal):", statsErr);
  }

  console.info("[processReferralReward] ✅ Referral reward issued successfully:", {
    orderId, referralId: pendingRef.id, referrerId: refCode.user_id, rewardAmount, code: pendingRef.code,
  });
}


/* ── CSV Export ── */

function exportCSV(orders: OrderWithItems[]) {
  const headers = [
    "Order ID", "Order Date", "Order Status", "Customer Name", "Phone", "Email",
    "Delivery Address", "Delivery Zone", "Delivery Date", "Delivery Time", "Order Type",
    "Product", "Size", "Extras", "Quantity", "Unit Price (₦)", "Line Total (₦)",
    "Subtotal (₦)", "Delivery Fee (₦)", "Promo Discount (₦)", "Wallet Used (₦)", "Order Total (₦)",
    "Promo Code", "Referral Code", "Notes",
  ];

  const rows: (string | number)[][] = [];

  for (const o of orders) {
    const items = o.order_items ?? [];
    const orderDate = new Date(o.created_at).toLocaleString("en-GB");
    const deliveryDate = o.delivery_date
      ? new Date(o.delivery_date + "T12:00:00").toLocaleDateString("en-GB")
      : "";

    const orderType = o.delivery_address?.trim().toLowerCase().startsWith("pick up:") ? "Pickup" : "Delivery";

    /* If an order has no items (edge case), still export one row for the order */
    const itemList = items.length > 0 ? items : [null];

    for (const [index, item] of itemList.entries()) {
      const extrasStr = item
        ? (item.extras ?? []).map((e) => `${e.name} ×${e.quantity}`).join(", ")
        : "";
      const unitPrice  = item ? Number(item.price) : 0;
      const lineTotal  = item ? Number(item.price) * item.quantity : 0;

      rows.push([
        `#${o.id.slice(0, 8).toUpperCase()}`,
        orderDate,
        labelMap[o.status] ?? o.status,
        o.customer_name,
        o.customer_phone,
        o.customer_email ?? "",
        o.delivery_address,
        o.delivery_zones?.label ?? "",
        deliveryDate,
        o.delivery_time ?? "",
        orderType,
        item?.product_name ?? "",
        item?.size ?? "",
        extrasStr,
        item?.quantity ?? "",
        unitPrice,
        lineTotal,
        index === 0 ? Number(o.subtotal) : "",
        index === 0 ? Number(o.delivery_fee) : "",
        index === 0 ? Number(o.discount_amount) - Number(o.referral_wallet_used) : "",
        index === 0 ? Number(o.referral_wallet_used) : "",
        index === 0 ? Number(o.total) : "",
        o.promo_code ?? "",
        o.referral_code_used ?? "",
        o.special_instructions ?? "",
      ]);
    }
  }

  const csv = [headers, ...rows]
    .map((r) => r.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(","))
    .join("\n");

  const blob = new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `ochel-orders-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/* ── PDF / Print for individual order ── */
function printOrderPDF(order: OrderWithItems) {
  const win = window.open("", "_blank", "width=700,height=900");
  if (!win) {
    toast.error("Pop-up blocked. Allow pop-ups for this site to print orders.");
    return;
  }
  const promoDiscount = Number(order.discount_amount) - Number(order.referral_wallet_used);
  const itemRows = (order.order_items || [])
    .map(
      (i) =>
        `<tr>
          <td style="padding:6px 8px;border-bottom:1px solid #eee;">
            ${i.product_name}${i.size ? ` <span style="color:#888;font-size:12px">(${i.size})</span>` : ""}
            ${(i.extras?.length ?? 0) > 0 ? `<br/><small style="color:#22c55e">+ ${(i.extras ?? []).map((e: {name:string;quantity:number}) => `${e.name} ×${e.quantity}`).join(", ")}</small>` : ""}
            ${i.note ? `<br/><small style="color:#888;font-style:italic">"${i.note}"</small>` : ""}
          </td>
          <td style="padding:6px 8px;border-bottom:1px solid #eee;text-align:center;">${i.quantity}</td>
          <td style="padding:6px 8px;border-bottom:1px solid #eee;text-align:right;">₦${(i.price * i.quantity).toLocaleString("en-NG")}</td>
        </tr>`
    )
    .join("");

  win.document.write(`<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8"/>
  <title>Order #${order.id.slice(0, 8).toUpperCase()} — O'chel Foods</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: Arial, sans-serif; font-size: 14px; color: #222; padding: 32px; max-width: 640px; margin: 0 auto; }
    .header { display: flex; align-items: center; justify-content: space-between; border-bottom: 3px solid #E8192C; padding-bottom: 16px; margin-bottom: 20px; }
    .brand { font-size: 24px; font-weight: 900; color: #E8192C; }
    .order-id { font-family: monospace; font-size: 18px; font-weight: 700; color: #444; }
    .section { margin-bottom: 20px; }
    .section-title { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 1px; color: #888; margin-bottom: 8px; }
    .info-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px 24px; }
    .info-item label { font-size: 11px; color: #888; display: block; }
    .info-item span { font-size: 13px; font-weight: 600; color: #222; }
    table { width: 100%; border-collapse: collapse; margin-bottom: 16px; }
    thead th { background: #f8f8f8; padding: 8px; text-align: left; font-size: 11px; text-transform: uppercase; letter-spacing: 0.5px; color: #666; }
    thead th:last-child { text-align: right; }
    thead th:nth-child(2) { text-align: center; }
    .totals { border-top: 2px solid #eee; padding-top: 12px; }
    .total-row { display: flex; justify-content: space-between; margin-bottom: 4px; font-size: 13px; }
    .total-row.grand { font-size: 18px; font-weight: 700; color: #E8192C; margin-top: 8px; border-top: 1px solid #eee; padding-top: 8px; }
    .status-badge { display: inline-block; padding: 3px 10px; border-radius: 12px; font-size: 12px; font-weight: 700; background: #f3f4f6; color: #555; }
    .print-btn { display: block; margin: 24px auto 0; padding: 10px 32px; background: #E8192C; color: white; border: none; border-radius: 8px; font-size: 15px; font-weight: 700; cursor: pointer; }
    @media print { .print-btn { display: none; } body { padding: 16px; } }
  </style>
</head>
<body>
  <div class="header">
    <div class="brand">O'chel Foods</div>
    <div class="order-id">#${order.id.slice(0, 8).toUpperCase()}</div>
  </div>

  <div class="section">
    <div class="section-title">Customer & Delivery</div>
    <div class="info-grid">
      <div class="info-item"><label>Customer</label><span>${order.customer_name}</span></div>
      <div class="info-item"><label>Phone</label><span>${order.customer_phone}</span></div>
      ${order.customer_email ? `<div class="info-item"><label>Email</label><span>${order.customer_email}</span></div>` : ""}
      <div class="info-item"><label>Order Date</label><span>${new Date(order.created_at).toLocaleString("en-GB")}</span></div>
      ${order.delivery_date ? `<div class="info-item"><label>Delivery Date</label><span>${new Date(order.delivery_date + "T12:00:00").toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "long", year: "numeric" })}</span></div>` : ""}
      ${order.delivery_time ? `<div class="info-item"><label>Delivery Time</label><span>${order.delivery_time}</span></div>` : ""}
      ${order.delivery_zones?.label ? `<div class="info-item"><label>Zone</label><span>${order.delivery_zones.label}</span></div>` : ""}
      <div class="info-item" style="grid-column:1/-1"><label>Address</label><span>${order.delivery_address}</span></div>
      ${order.special_instructions ? `<div class="info-item" style="grid-column:1/-1"><label>Notes</label><span>${order.special_instructions}</span></div>` : ""}
    </div>
  </div>

  <div class="section">
    <div class="section-title">Items Ordered</div>
    <table>
      <thead><tr><th>Item</th><th>Qty</th><th style="text-align:right">Price</th></tr></thead>
      <tbody>${itemRows}</tbody>
    </table>
    <div class="totals">
      <div class="total-row"><span>Subtotal</span><span>₦${Number(order.subtotal).toLocaleString("en-NG")}</span></div>
      <div class="total-row"><span>Delivery Fee</span><span>₦${Number(order.delivery_fee).toLocaleString("en-NG")}</span></div>
      ${promoDiscount > 0 ? `<div class="total-row" style="color:#22c55e"><span>Discount${order.promo_code ? ` (${order.promo_code})` : ""}</span><span>-₦${promoDiscount.toLocaleString("en-NG")}</span></div>` : ""}
      ${Number(order.referral_wallet_used) > 0 ? `<div class="total-row" style="color:#22c55e"><span>Wallet Used</span><span>-₦${Number(order.referral_wallet_used).toLocaleString("en-NG")}</span></div>` : ""}
      <div class="total-row grand"><span>Total</span><span>₦${Number(order.total).toLocaleString("en-NG")}</span></div>
    </div>
  </div>

  <div class="section">
    <div class="section-title">Order Status</div>
    <span class="status-badge">${labelMap[order.status] ?? order.status}</span>
  </div>

  <button class="print-btn" onclick="window.print()">🖨️ Print / Save as PDF</button>
</body>
</html>`);
  win.document.close();
  win.focus();
  setTimeout(() => win.print(), 500);
}

/* ── Unique delivery zones from orders list ── */
function getUniqueZones(orders: OrderWithItems[]) {
  const map = new Map<string, string>();
  orders.forEach((o) => {
    if (o.delivery_zone_id && o.delivery_zones?.label) {
      map.set(o.delivery_zone_id, o.delivery_zones.label);
    }
  });
  return Array.from(map.entries()).map(([id, label]) => ({ id, label }));
}

type DatePreset = "this_month" | "today" | "this_week" | "last_month" | "all" | "custom";

const DATE_PRESETS: { value: DatePreset; label: string }[] = [
  { value: "this_month", label: "This Month" },
  { value: "today",      label: "Today" },
  { value: "this_week",  label: "This Week" },
  { value: "last_month", label: "Last Month" },
  { value: "all",        label: "All Time" },
  { value: "custom",     label: "Custom Range" },
];

function getPageNumbers(currentPage: number, totalPages: number): (number | string)[] {
  if (totalPages <= 7) {
    return Array.from({ length: totalPages }, (_, i) => i + 1);
  }
  if (currentPage <= 4) {
    return [1, 2, 3, 4, 5, "...", totalPages];
  }
  if (currentPage >= totalPages - 3) {
    return [1, "...", totalPages - 4, totalPages - 3, totalPages - 2, totalPages - 1, totalPages];
  }
  return [1, "...", currentPage - 1, currentPage, currentPage + 1, "...", totalPages];
}

export default function AdminOrders() {
  const [orders, setOrders] = useState<OrderWithItems[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [loading, setLoading] = useState(true);

  // Pagination
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);

  // Search (with debounce)
  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");

  // Filters
  const [datePreset, setDatePreset] = useState<DatePreset>("this_month");
  const [pendingOrdersOnly, setPendingOrdersOnly] = useState(false);
  const [customStart, setCustomStart] = useState("");
  const [customEnd, setCustomEnd] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [dateFilter, setDateFilter] = useState("");
  const [zoneFilter, setZoneFilter] = useState("");
  const [allZones, setAllZones] = useState<{ id: string; label: string }[]>([]);

  // Other UI state
  const [selected, setSelected] = useState<OrderWithItems | null>(null);
  const [updating, setUpdating] = useState<string | null>(null);
  const [showFilters, setShowFilters] = useState(false);
  const [showManualOrder, setShowManualOrder] = useState(false);
  const [timeline, setTimeline] = useState<DBOrderTimeline[]>([]);
  const [timelineLoading, setTimelineLoading] = useState(false);
  const [exporting, setExporting] = useState(false);

  /* Mark all as read when admin opens this page */
  const { markAllRead } = useNotifications();
  useEffect(() => { markAllRead(); }, []);

  /* Debounce search input */
  useEffect(() => {
    const timer = setTimeout(() => {
      setSearch(searchInput);
      setPage(1);
    }, 300);
    return () => clearTimeout(timer);
  }, [searchInput]);

  /* Load all delivery zones for the filter dropdown */
  useEffect(() => {
    supabase
      .from("delivery_zones")
      .select("id, label")
      .order("sort_order", { ascending: true })
      .then(({ data }) => {
        if (data && data.length > 0) {
          setAllZones(data);
        }
      });
  }, []);

  /* Date calculation for presets */
  const getDateRangeForPreset = useCallback((preset: DatePreset, cStart: string, cEnd: string) => {
    const now = new Date();
    if (preset === "today") {
      const s = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
      const e = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);
      return { start: s.toISOString(), end: e.toISOString() };
    }
    if (preset === "this_week") {
      const s = new Date(now);
      s.setDate(now.getDate() - 6);
      s.setHours(0, 0, 0, 0);
      const e = new Date(now);
      e.setHours(23, 59, 59, 999);
      return { start: s.toISOString(), end: e.toISOString() };
    }
    if (preset === "this_month") {
      const s = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
      const e = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999);
      return { start: s.toISOString(), end: e.toISOString() };
    }
    if (preset === "last_month") {
      const s = new Date(now.getFullYear(), now.getMonth() - 1, 1, 0, 0, 0, 0);
      const e = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999);
      return { start: s.toISOString(), end: e.toISOString() };
    }
    if (preset === "custom") {
      const s = cStart ? new Date(cStart + "T00:00:00").toISOString() : null;
      const e = cEnd ? new Date(cEnd + "T23:59:59.999").toISOString() : null;
      return { start: s, end: e };
    }
    // "all"
    return { start: null, end: null };
  }, []);

  /* Construct query with current filters */
  const buildOrdersQuery = useCallback((selectStr: string, countType?: "exact") => {
    let q = supabase
      .from("orders")
      .select(selectStr, countType ? { count: countType } : undefined);

    if (!pendingOrdersOnly) {
      const { start, end } = getDateRangeForPreset(datePreset, customStart, customEnd);
      if (start) q = q.gte("created_at", start);
      if (end) q = q.lte("created_at", end);
    }

    if (pendingOrdersOnly) {
      q = q.eq("status", "pending");
    } else if (statusFilter !== "all") {
      q = q.eq("status", statusFilter);
    }
    if (dateFilter) {
      q = q.eq("delivery_date", dateFilter);
    }
    if (zoneFilter) {
      q = q.eq("delivery_zone_id", zoneFilter);
    }

    const term = search.trim().replace(/['"%,]/g, "");
    if (term) {
      const hex = term.replace(/^#/, "");
      if (/^[0-9a-fA-F]{8}$/.test(hex)) {
        const lower = hex.toLowerCase();
        q = q.gte("id", `${lower}-0000-0000-0000-000000000000`)
             .lte("id", `${lower}-ffff-ffff-ffff-ffffffffffff`);
      } else if (/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/i.test(hex)) {
        q = q.eq("id", hex);
      } else {
        q = q.or(`customer_name.ilike.%${term}%,customer_phone.ilike.%${term}%,customer_email.ilike.%${term}%`);
      }
    }

    return q.order("created_at", { ascending: false });
  }, [datePreset, pendingOrdersOnly, customStart, customEnd, statusFilter, dateFilter, zoneFilter, search, getDateRangeForPreset]);

  /* Main paginated load function */
  const load = useCallback(async () => {
    setLoading(true);
    try {
      const from = (page - 1) * pageSize;
      const to = from + pageSize - 1;

      const q = buildOrdersQuery("*, order_items(*), delivery_zones(label, price)", "exact");
      const { data, count, error } = await q.range(from, to);

      if (error) throw error;
      setOrders((data as unknown as OrderWithItems[]) ?? []);
      setTotalCount(count ?? 0);
    } catch (err) {
      console.error("[AdminOrders] Load error:", err);
      toast.error("Failed to load orders");
    } finally {
      setLoading(false);
    }
  }, [page, pageSize, buildOrdersQuery]);

  useEffect(() => { load(); }, [load]);

  /* ── Timeline: fetch when an order is selected ── */
  useEffect(() => {
    if (!selected) { setTimeline([]); return; }
    setTimelineLoading(true);
    supabase
      .from("order_timeline")
      .select("*")
      .eq("order_id", selected.id)
      .order("created_at", { ascending: true })
      .then(({ data }) => {
        setTimeline((data as DBOrderTimeline[]) ?? []);
        setTimelineLoading(false);
      });
  }, [selected?.id]);

  /* ── Timeline: realtime updates for the open order ── */
  useEffect(() => {
    if (!selected) return;
    const ch = supabase
      .channel(`order-timeline-${selected.id}`)
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "order_timeline", filter: `order_id=eq.${selected.id}` },
        (payload) => {
          const entry = payload.new as DBOrderTimeline;
          setTimeline((prev) => {
            if (prev.find((e) => e.id === entry.id)) return prev;
            return [...prev, entry];
          });
        }
      )
      .subscribe();
    return () => { supabase.removeChannel(ch); };
  }, [selected?.id]);

  /* ── Supabase Realtime — live order updates ── */
  const ordersRef = useRef(orders);
  useEffect(() => { ordersRef.current = orders; }, [orders]);

  useEffect(() => {
    const channel = supabase
      .channel("admin-orders-live")
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "orders" },
        async (payload) => {
          const newOrder = payload.new as OrderWithItems;
          const { data: items } = await supabase
            .from("order_items")
            .select("*")
            .eq("order_id", newOrder.id);

          setTotalCount((prev) => prev + 1);
          setOrders((prev) => {
            if (prev.find((o) => o.id === newOrder.id)) return prev;
            if (page === 1) {
              return [{ ...newOrder, order_items: items ?? [] }, ...prev.slice(0, pageSize - 1)];
            }
            return prev;
          });
        }
      )
      .on(
        "postgres_changes",
        { event: "UPDATE", schema: "public", table: "orders" },
        (payload) => {
          const updated = payload.new as DBOrder;
          if (pendingOrdersOnly) {
            void load();
          } else {
            setOrders((prev) =>
              prev.map((o) => (o.id === updated.id ? { ...o, ...updated } : o))
            );
          }
          setSelected((prev) =>
            prev?.id === updated.id ? { ...prev, ...updated } : prev
          );
        }
      )
      .subscribe((status) => {
        if (status === "CHANNEL_ERROR") {
          console.info("[AdminOrders] Realtime not enabled. Enable it in Supabase dashboard for live updates.");
        }
      });

    return () => { supabase.removeChannel(channel); };
  }, [page, pageSize, pendingOrdersOnly, load]);

  const updateStatus = async (orderId: string, status: string) => {
    setUpdating(orderId);

    const { error } = await supabase
      .from("orders")
      .update({ status, updated_at: new Date().toISOString() })
      .eq("id", orderId);
    if (error) {
      toast.error("Failed to update status");
      setUpdating(null);
      return;
    }

    setUpdating(null);
    setOrders((prev) => prev.map((o) => o.id === orderId ? { ...o, status: status as DBOrder["status"] } : o));
    if (selected?.id === orderId) setSelected((prev) => prev ? { ...prev, status: status as DBOrder["status"] } : null);
    if (pendingOrdersOnly) void load();

    /* Record timeline entry — fire-and-forget; realtime will push it back */
    supabase.from("order_timeline").insert({ order_id: orderId, status }).then(() => {});

    toast.success(`Order marked as ${labelMap[status]}`);

    /* Auto-send WhatsApp notification to customer */
    const order = orders.find((o) => o.id === orderId);
    if (order) {
      const statusMessages: Record<string, string> = {
        confirmed:        `Hi ${order.customer_name}! ✅ Your O'chel Foods order #${orderId.slice(0, 8).toUpperCase()} has been *confirmed* and we're getting it ready for you!`,
        preparing:        `Hi ${order.customer_name}! 👨‍🍳 Your O'chel Foods order #${orderId.slice(0, 8).toUpperCase()} is now being *prepared*. Won't be long!`,
        out_for_delivery: `Hi ${order.customer_name}! 🛵 Your O'chel Foods order #${orderId.slice(0, 8).toUpperCase()} is *on its way* to you. Please be available to receive it!`,
        delivered:        `Hi ${order.customer_name}! 🎉 Your O'chel Foods order #${orderId.slice(0, 8).toUpperCase()} has been *delivered*. Enjoy your meal! Thank you for choosing O'chel Foods ❤️`,
        cancelled:        `Hi ${order.customer_name}! We're sorry, your O'chel Foods order #${orderId.slice(0, 8).toUpperCase()} has been *cancelled*. Please contact us for more info.`,
      };
      const message = statusMessages[status];
      if (message) {
        const rawPhone = order.customer_phone.replace(/\D/g, "");
        const phone = rawPhone.startsWith("0") ? "234" + rawPhone.slice(1) : rawPhone.startsWith("234") ? rawPhone : "234" + rawPhone;
        window.open(`https://wa.me/${phone}?text=${encodeURIComponent(message)}`, "_blank", "noopener,noreferrer");
      }
    }

    if (status === "confirmed") {
      processReferralReward(orderId).catch((err) => {
        console.error("[updateStatus] processReferralReward threw unexpectedly:", err, { orderId });
      });
    }
  };

  // Unique zones for filter dropdown (prefer all fetched zones, fallback to loaded orders)
  const uniqueZones = allZones.length > 0 ? allZones : getUniqueZones(orders);

  const openDetail = async (order: OrderWithItems) => {
    if (!order.order_items || order.order_items.length === 0) {
      const { data } = await supabase.from("order_items").select("*").eq("order_id", order.id);
      setSelected({ ...order, order_items: data ?? [] });
    } else {
      setSelected(order);
    }
  };

  /* Export CSV of all matching orders (across pages) */
  const handleExportCSV = async () => {
    setExporting(true);
    const progressToastId = toast.loading("Exporting orders...");
    try {
      const pageSize = 1000;
      const allOrders: OrderWithItems[] = [];
      let from = 0;
      while (true) {
        const q = buildOrdersQuery("*, order_items(*), delivery_zones(label, price)")
          .order("id", { ascending: false });
        const { data, error } = await q.range(from, from + pageSize - 1);
        if (error) throw error;
        const pageOrders = (data ?? []) as unknown as OrderWithItems[];
        allOrders.push(...pageOrders);
        toast.loading(`Exporting orders... ${allOrders.length} loaded`, { id: progressToastId });
        if (pageOrders.length < pageSize) break;
        from += pageSize;
      }

      if (allOrders.length > 0) {
        exportCSV(allOrders);
        toast.success(`Exported ${allOrders.length} orders to CSV`, { id: progressToastId });
      } else {
        toast.info("No orders found to export", { id: progressToastId });
      }
    } catch (error: unknown) {
      console.error("[AdminOrders] CSV export failed:", error);
      toast.error("Failed to export orders", { id: progressToastId });
    } finally {
      setExporting(false);
    }
  };

  const activeFilterCount = [
    statusFilter !== "all",
    !!dateFilter,
    !!zoneFilter,
    datePreset !== "this_month",
  ].filter(Boolean).length;

  const handleClearFilters = () => {
    setStatusFilter("all");
    setDateFilter("");
    setZoneFilter("");
    setDatePreset("this_month");
    setPendingOrdersOnly(false);
    setCustomStart("");
    setCustomEnd("");
    setSearchInput("");
    setSearch("");
    setPage(1);
  };

  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
  const fromItem = totalCount === 0 ? 0 : (page - 1) * pageSize + 1;
  const toItem = Math.min(totalCount, page * pageSize);

  return (
    <div className="space-y-4">
      {/* Search + Date presets + Actions bar */}
      <div className="flex flex-wrap gap-3 items-center">
        {/* Search input */}
        <div className="relative flex-1 min-w-52">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
          <input
            placeholder="Search by name, phone, order ID…"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            className="w-full border-2 border-gray-200 focus:border-[#E8192C] rounded-xl px-3 py-2 pl-9 pr-8 text-sm font-[Montserrat] focus:outline-none"
          />
          {searchInput && (
            <button
              onClick={() => { setSearchInput(""); setSearch(""); setPage(1); }}
              className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        {/* Date presets */}
        <div className="flex flex-wrap items-center gap-1 bg-gray-100 p-1 rounded-xl">
          {DATE_PRESETS.map((p) => (
            <button
              key={p.value}
              onClick={() => { setDatePreset(p.value); setPendingOrdersOnly(false); setPage(1); }}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold font-[Montserrat] transition-all ${
                !pendingOrdersOnly && datePreset === p.value
                  ? "bg-white text-[#E8192C] shadow-sm"
                  : "text-gray-500 hover:text-gray-800"
              }`}
            >
              {p.label}
            </button>
          ))}
          <button
            onClick={() => { setPendingOrdersOnly(true); setPage(1); }}
            aria-pressed={pendingOrdersOnly}
            className={`px-3 py-1.5 rounded-lg text-xs font-semibold font-[Montserrat] transition-all ${
              pendingOrdersOnly
                ? "bg-white text-[#E8192C] shadow-sm"
                : "text-gray-500 hover:text-gray-800"
            }`}
          >
            Pending Orders
          </button>
        </div>

        {/* Filters toggle */}
        <button
          onClick={() => setShowFilters((v) => !v)}
          className={`flex items-center gap-2 border-2 px-3 py-2 rounded-xl text-sm font-[Montserrat] transition-colors relative ${
            showFilters || activeFilterCount > 0
              ? "border-[#E8192C] text-[#E8192C] bg-red-50"
              : "border-gray-200 text-gray-600 hover:border-gray-300"
          }`}
        >
          <Filter className="w-4 h-4" />
          Filters
          {activeFilterCount > 0 && (
            <span className="absolute -top-1.5 -right-1.5 w-4 h-4 bg-[#E8192C] text-white text-xs font-bold rounded-full flex items-center justify-center">
              {activeFilterCount}
            </span>
          )}
        </button>

        {/* CSV Export */}
        <button
          onClick={handleExportCSV}
          disabled={exporting || loading || totalCount === 0}
          title="Export filtered orders as CSV"
          className="flex items-center gap-2 border border-gray-200 hover:border-gray-300 text-gray-600 px-3 py-2 rounded-xl text-sm font-[Montserrat] transition-colors disabled:opacity-40"
        >
          <Download className={`w-4 h-4 ${exporting ? "animate-bounce" : ""}`} />
          {exporting ? "Exporting…" : "CSV"}
        </button>

        {/* Refresh */}
        <button
          onClick={load}
          className="flex items-center gap-2 border border-gray-200 hover:border-gray-300 text-gray-600 px-3 py-2 rounded-xl text-sm font-[Montserrat] transition-colors"
        >
          <RefreshCw className={`w-4 h-4 ${loading ? "animate-spin" : ""}`} /> Refresh
        </button>

        {/* Add Manual Order */}
        <button
          onClick={() => setShowManualOrder(true)}
          className="flex items-center gap-2 bg-[#E8192C] hover:bg-[#c8151f] text-white px-4 py-2 rounded-xl text-sm font-bold font-[Montserrat] transition-colors"
        >
          <Plus className="w-4 h-4" /> Add Order
        </button>
      </div>

      {/* Filter panel */}
      {showFilters && (
        <div className="bg-white rounded-2xl border border-gray-100 p-4 flex flex-wrap gap-4 items-end">
          {/* Status filter */}
          <div className="flex flex-col gap-1 min-w-40">
            <label className="text-xs font-semibold text-gray-500 font-[Montserrat] uppercase tracking-wide">Order Status</label>
            <select
              value={pendingOrdersOnly ? "pending" : statusFilter}
              disabled={pendingOrdersOnly}
              onChange={(e) => { setStatusFilter(e.target.value); setPage(1); }}
              className="border-2 border-gray-200 rounded-xl px-3 py-2 text-sm font-[Montserrat] focus:outline-none focus:border-[#E8192C]"
            >
              <option value="all">All Statuses</option>
              {STATUSES.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
            </select>
          </div>

          {/* Delivery date filter */}
          <div className="flex flex-col gap-1 min-w-40">
            <label className="text-xs font-semibold text-gray-500 font-[Montserrat] uppercase tracking-wide">Delivery Date</label>
            <input
              type="date"
              value={dateFilter}
              onChange={(e) => { setDateFilter(e.target.value); setPage(1); }}
              className="border-2 border-gray-200 rounded-xl px-3 py-2 text-sm font-[Montserrat] focus:outline-none focus:border-[#E8192C]"
            />
          </div>

          {/* Zone filter */}
          {uniqueZones.length > 0 && (
            <div className="flex flex-col gap-1 min-w-40">
              <label className="text-xs font-semibold text-gray-500 font-[Montserrat] uppercase tracking-wide">Delivery Zone</label>
              <select
                value={zoneFilter}
                onChange={(e) => { setZoneFilter(e.target.value); setPage(1); }}
                className="border-2 border-gray-200 rounded-xl px-3 py-2 text-sm font-[Montserrat] focus:outline-none focus:border-[#E8192C]"
              >
                <option value="">All Zones</option>
                {uniqueZones.map((z) => <option key={z.id} value={z.id}>{z.label}</option>)}
              </select>
            </div>
          )}

          {/* Custom Date Range pickers */}
          <div className="flex flex-col gap-1 min-w-36">
            <label className="text-xs font-semibold text-gray-500 font-[Montserrat] uppercase tracking-wide">Created From</label>
            <input
              type="date"
              value={customStart}
              onChange={(e) => { setCustomStart(e.target.value); setDatePreset("custom"); setPendingOrdersOnly(false); setPage(1); }}
              className="border-2 border-gray-200 rounded-xl px-3 py-2 text-sm font-[Montserrat] focus:outline-none focus:border-[#E8192C]"
            />
          </div>
          <div className="flex flex-col gap-1 min-w-36">
            <label className="text-xs font-semibold text-gray-500 font-[Montserrat] uppercase tracking-wide">Created To</label>
            <input
              type="date"
              value={customEnd}
              onChange={(e) => { setCustomEnd(e.target.value); setDatePreset("custom"); setPendingOrdersOnly(false); setPage(1); }}
              className="border-2 border-gray-200 rounded-xl px-3 py-2 text-sm font-[Montserrat] focus:outline-none focus:border-[#E8192C]"
            />
          </div>

          {/* Clear filters */}
          {activeFilterCount > 0 && (
            <div className="flex flex-col justify-end">
              <button
                onClick={handleClearFilters}
                className="text-xs text-[#E8192C] font-semibold font-[Montserrat] px-3 py-2 rounded-xl hover:bg-red-50 border border-[#E8192C] transition-colors"
              >
                Clear Filters
              </button>
            </div>
          )}
        </div>
      )}

      {/* Results count & page size */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-gray-500 font-[Montserrat]">
          {loading ? (
            "Loading orders…"
          ) : totalCount === 0 ? (
            "No orders found"
          ) : (
            <>
              Showing <strong className="text-gray-800">{fromItem}–{toItem}</strong> of{" "}
              <strong className="text-gray-800">{totalCount.toLocaleString()}</strong> orders
              {!pendingOrdersOnly && datePreset !== "all" && (
                <span className="text-gray-400 ml-1">
                  ({DATE_PRESETS.find((p) => p.value === datePreset)?.label})
                </span>
              )}
              {pendingOrdersOnly && <span className="text-gray-400 ml-1">(Pending Orders)</span>}
            </>
          )}
        </p>

        <div className="flex items-center gap-3">
          <div className="flex items-center gap-1.5 text-xs font-[Montserrat] text-gray-400">
            <span>Per page:</span>
            <select
              value={pageSize}
              onChange={(e) => { setPageSize(Number(e.target.value)); setPage(1); }}
              className="border border-gray-200 rounded-lg px-2 py-1 text-xs font-semibold text-gray-700 bg-white focus:outline-none"
            >
              <option value={25}>25</option>
              <option value={50}>50</option>
              <option value={100}>100</option>
            </select>
          </div>
          <div className="flex items-center gap-1.5">
            <div className="w-2 h-2 bg-green-400 rounded-full animate-pulse" />
            <p className="text-xs text-gray-400 font-[Montserrat]">Live</p>
          </div>
        </div>
      </div>

      {/* Orders Table */}
      <div className="bg-white rounded-2xl border border-gray-100 overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm font-[Montserrat]">
            <thead>
              <tr className="bg-gray-50 text-left text-gray-500 text-xs uppercase tracking-wide">
                <th className="px-4 py-3 font-semibold">Order</th>
                <th className="px-4 py-3 font-semibold">Customer</th>
                <th className="px-4 py-3 font-semibold">Zone</th>
                <th className="px-4 py-3 font-semibold">Delivery Date</th>
                <th className="px-4 py-3 font-semibold">Total</th>
                <th className="px-4 py-3 font-semibold">Status</th>
                <th className="px-4 py-3 font-semibold">Update</th>
                <th className="px-4 py-3 font-semibold">Ordered</th>
                <th className="px-4 py-3 font-semibold"></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-50">
              {loading ? (
                <tr>
                  <td colSpan={9} className="text-center py-12 text-gray-400 font-[Montserrat]">Loading orders…</td>
                </tr>
              ) : orders.length === 0 ? (
                <tr>
                  <td colSpan={9} className="text-center py-12 text-gray-400 font-[Montserrat]">
                    No orders found
                    {!pendingOrdersOnly && datePreset !== "all" && (
                      <button
                        onClick={() => { setDatePreset("all"); setPage(1); }}
                        className="block mx-auto mt-2 text-xs text-[#E8192C] underline font-semibold"
                      >
                        Search across All Time
                      </button>
                    )}
                  </td>
                </tr>
              ) : (
                orders.map((o) => (
                  <tr key={o.id} className="hover:bg-gray-50 transition-colors">
                    <td
                      className="px-4 py-3 font-mono text-xs text-[#E8192C] cursor-pointer hover:underline"
                      onClick={() => openDetail(o)}
                    >
                      #{o.id.slice(0, 8).toUpperCase()}
                    </td>
                    <td className="px-4 py-3">
                      <p className="font-semibold text-gray-800">{o.customer_name}</p>
                      <p className="text-gray-400 text-xs">{o.customer_phone}</p>
                      {(o.order_items?.length ?? 0) > 0 && (
                        <p className="text-gray-500 text-xs mt-0.5 leading-snug max-w-[180px]">
                          {o.order_items!.map((i) => `${i.product_name}${i.size ? ` (${i.size})` : ""} ×${i.quantity}`).join(", ")}
                        </p>
                      )}
                    </td>
                    <td className="px-4 py-3 text-gray-600 text-xs">
                      {o.delivery_zones?.label || <span className="text-gray-300">—</span>}
                    </td>
                    <td className="px-4 py-3 text-gray-600 text-xs">
                      {o.delivery_date ? (
                        <span className="bg-blue-50 text-blue-700 px-2 py-0.5 rounded-lg font-semibold">
                          {new Date(o.delivery_date + "T12:00:00").toLocaleDateString("en-GB", {
                            day: "numeric", month: "short",
                          })}
                        </span>
                      ) : (
                        <span className="text-gray-300">—</span>
                      )}
                    </td>
                    <td
                      className="px-4 py-3 font-semibold text-[#E8192C] cursor-pointer hover:underline"
                      onClick={() => openDetail(o)}
                    >
                      {formatPrice(Number(o.total))}
                    </td>
                    <td className="px-4 py-3">
                      <span className={`px-2 py-0.5 rounded-full text-xs font-bold ${colorMap[o.status] ?? "bg-gray-100 text-gray-500"}`}>
                        {labelMap[o.status] ?? o.status}
                      </span>
                    </td>
                    <td className="px-4 py-3">
                      <select
                        value={o.status}
                        disabled={updating === o.id || o.status === "delivered" || o.status === "cancelled"}
                        onChange={(e) => updateStatus(o.id, e.target.value)}
                        className="border border-gray-200 rounded-lg px-2 py-1 text-xs font-[Montserrat] focus:outline-none disabled:opacity-40 disabled:cursor-not-allowed"
                      >
                        {STATUSES.map((s) => (
                          <option key={s.value} value={s.value}>{s.label}</option>
                        ))}
                      </select>
                    </td>
                    <td className="px-4 py-3 text-gray-400 text-xs">
                      {new Date(o.created_at).toLocaleDateString("en-GB", { day: "numeric", month: "short" })}
                      <br />
                      {new Date(o.created_at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-1">
                        <button
                          onClick={() => openDetail(o)}
                          title="View order details"
                          className="text-gray-400 hover:text-[#E8192C] transition-colors p-1.5 rounded-lg hover:bg-red-50"
                        >
                          <Eye className="w-4 h-4" />
                        </button>
                        <button
                          onClick={() => printOrderPDF(o)}
                          title="Print / Export PDF"
                          className="text-gray-400 hover:text-blue-600 transition-colors p-1.5 rounded-lg hover:bg-blue-50"
                        >
                          <Printer className="w-4 h-4" />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Pagination Bar */}
      {totalPages > 1 && (
        <div className="flex flex-col sm:flex-row items-center justify-between gap-3 bg-white rounded-2xl border border-gray-100 p-4">
          <p className="text-xs text-gray-500 font-[Montserrat]">
            Showing <strong className="text-gray-800">{fromItem}</strong> to{" "}
            <strong className="text-gray-800">{toItem}</strong> of{" "}
            <strong className="text-gray-800">{totalCount.toLocaleString()}</strong> orders
          </p>

          <div className="flex items-center gap-1 font-[Montserrat]">
            <button
              onClick={() => setPage(1)}
              disabled={page === 1 || loading}
              className="p-2 rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-50 disabled:opacity-30 disabled:hover:bg-transparent transition-colors"
              title="First Page"
            >
              <ChevronsLeft className="w-4 h-4" />
            </button>
            <button
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              disabled={page === 1 || loading}
              className="p-2 rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-50 disabled:opacity-30 disabled:hover:bg-transparent transition-colors"
              title="Previous Page"
            >
              <ChevronLeft className="w-4 h-4" />
            </button>

            {/* Page number buttons */}
            <div className="flex items-center gap-1 mx-1">
              {getPageNumbers(page, totalPages).map((p, idx) =>
                typeof p === "number" ? (
                  <button
                    key={p}
                    onClick={() => setPage(p)}
                    disabled={loading}
                    className={`w-8 h-8 rounded-lg text-xs font-bold transition-colors ${
                      page === p
                        ? "bg-[#E8192C] text-white"
                        : "border border-gray-200 text-gray-600 hover:bg-gray-50"
                    }`}
                  >
                    {p}
                  </button>
                ) : (
                  <span key={`dots-${idx}`} className="px-1 text-gray-400 text-xs">…</span>
                )
              )}
            </div>

            <button
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              disabled={page >= totalPages || loading}
              className="p-2 rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-50 disabled:opacity-30 disabled:hover:bg-transparent transition-colors"
              title="Next Page"
            >
              <ChevronRight className="w-4 h-4" />
            </button>
            <button
              onClick={() => setPage(totalPages)}
              disabled={page >= totalPages || loading}
              className="p-2 rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-50 disabled:opacity-30 disabled:hover:bg-transparent transition-colors"
              title="Last Page"
            >
              <ChevronsRight className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      {/* Manual order modal */}
      {showManualOrder && (
        <ManualOrderModal
          onClose={() => setShowManualOrder(false)}
          onOrderCreated={(newOrder) => {
            setOrders((prev) => {
              if (prev.find((o) => o.id === (newOrder as OrderWithItems).id)) return prev;
              return [newOrder as OrderWithItems, ...prev];
            });
            setTotalCount((prev) => prev + 1);
          }}
        />
      )}

      {/* Order detail modal */}
      {selected && (
        <div className="fixed inset-0 bg-black/50 z-50 flex items-start justify-center p-4 overflow-y-auto">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-lg my-4">
            <div className="flex items-center justify-between p-5 border-b">
              <h2 className="font-chewy text-xl text-gray-800">
                Order #{selected.id.slice(0, 8).toUpperCase()}
              </h2>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => printOrderPDF(selected)}
                  title="Print / Export PDF"
                  className="p-2 text-gray-400 hover:text-blue-600 hover:bg-blue-50 rounded-lg transition-colors"
                >
                  <Printer className="w-4 h-4" />
                </button>
                <button onClick={() => setSelected(null)}>
                  <X className="w-5 h-5 text-gray-400" />
                </button>
              </div>
            </div>
            <div className="p-5 space-y-4 max-h-[75vh] overflow-y-auto">
              {/* Customer info */}
              <div className="bg-gray-50 rounded-xl p-4 text-sm font-[Montserrat] space-y-1">
                <p><span className="text-gray-400">Name:</span> <strong>{selected.customer_name}</strong></p>
                <p><span className="text-gray-400">Phone:</span> <strong>{selected.customer_phone}</strong></p>
                {selected.customer_email && <p><span className="text-gray-400">Email:</span> {selected.customer_email}</p>}
                <p><span className="text-gray-400">Address:</span> {selected.delivery_address}</p>
                {selected.delivery_zones?.label && (
                  <p><span className="text-gray-400">Zone:</span> {selected.delivery_zones.label}</p>
                )}
                {selected.delivery_date && (
                  <p>
                    <span className="text-gray-400">Delivery Date:</span>{" "}
                    <strong className="text-blue-700">
                      {new Date(selected.delivery_date + "T12:00:00").toLocaleDateString("en-GB", {
                        weekday: "long", day: "numeric", month: "long", year: "numeric",
                      })}
                    </strong>
                  </p>
                )}
                {selected.delivery_time && <p><span className="text-gray-400">Delivery time:</span> {selected.delivery_time}</p>}
                {selected.special_instructions && <p><span className="text-gray-400">Notes:</span> {selected.special_instructions}</p>}
              </div>

              {/* Items */}
              <div>
                <h3 className="font-chewy text-base text-gray-700 mb-2">Items Ordered</h3>
                <div className="space-y-2">
                  {(selected.order_items || []).map((item) => (
                    <div key={item.id} className="flex justify-between items-start text-sm font-[Montserrat] border-b border-gray-50 pb-2">
                      <div>
                        <p className="font-semibold text-gray-800">{item.product_name} ×{item.quantity}</p>
                        {item.size && <p className="text-gray-400 text-xs">{item.size}</p>}
                        {(item.extras?.length ?? 0) > 0 && (
                          <p className="text-green-600 text-xs">
                            + {(item.extras ?? []).map((e) => `${e.name} ×${e.quantity}`).join(", ")}
                          </p>
                        )}
                        {item.note && <p className="text-gray-400 text-xs italic">"{item.note}"</p>}
                      </div>
                      <p className="font-semibold text-[#E8192C]">{formatPrice(item.price * item.quantity)}</p>
                    </div>
                  ))}
                </div>
              </div>

              {/* Totals */}
              <div className="bg-gray-50 rounded-xl p-4 text-sm font-[Montserrat] space-y-1">
                <div className="flex justify-between"><span className="text-gray-500">Subtotal</span><span>{formatPrice(Number(selected.subtotal))}</span></div>
                <div className="flex justify-between"><span className="text-gray-500">Delivery fee</span><span>{formatPrice(Number(selected.delivery_fee))}</span></div>
                {Number(selected.discount_amount) - Number(selected.referral_wallet_used) > 0 && (
                  <div className="flex justify-between text-green-600">
                    <span>Discount{selected.promo_code ? ` (${selected.promo_code})` : ""}</span>
                    <span>-{formatPrice(Number(selected.discount_amount) - Number(selected.referral_wallet_used))}</span>
                  </div>
                )}
                {selected.referral_wallet_used > 0 && (
                  <div className="flex justify-between text-green-600">
                    <span>Wallet used</span><span>-{formatPrice(Number(selected.referral_wallet_used))}</span>
                  </div>
                )}
                <div className="flex justify-between font-bold text-[#E8192C] text-base border-t border-gray-200 pt-2 mt-2">
                  <span>Total</span><span>{formatPrice(Number(selected.total))}</span>
                </div>
              </div>

              {/* Status update */}
              <div>
                <label className="text-sm font-semibold font-[Montserrat] text-gray-700 block mb-2">
                  Update Status
                  <span className="text-gray-400 font-normal ml-1">(triggers WhatsApp notification)</span>
                </label>
                <div className="grid grid-cols-3 gap-2">
                  {STATUSES.filter((s) => s.value !== selected.status).map((s) => (
                    <button
                      key={s.value}
                      onClick={() => updateStatus(selected.id, s.value)}
                      disabled={updating === selected.id}
                      className={`text-xs py-2 px-2 rounded-lg font-[Montserrat] font-semibold border transition-colors disabled:opacity-40 ${s.color} border-current`}
                    >
                      {s.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Order Timeline */}
              <div>
                <h3 className="text-sm font-semibold font-[Montserrat] text-gray-700 mb-3">Order Timeline</h3>
                {timelineLoading ? (
                  <p className="text-xs text-gray-400 font-[Montserrat]">Loading history…</p>
                ) : timeline.length === 0 ? (
                  <p className="text-xs text-gray-400 font-[Montserrat] italic">
                    No history yet — timeline entries will appear here as this order progresses.
                  </p>
                ) : (
                  <ol className="relative border-l-2 border-gray-100 space-y-0 ml-2">
                    {timeline.map((entry, idx) => {
                      const dt = new Date(entry.created_at);
                      const isFirst = idx === 0;
                      const isLast = idx === timeline.length - 1;
                      const date = dt.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
                      const time = dt.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
                      const prevDt = idx > 0 ? new Date(timeline[idx - 1].created_at) : null;
                      const sameDay = prevDt &&
                        prevDt.toDateString() === dt.toDateString();
                      return (
                        <li key={entry.id} className="relative pl-6 pb-4 last:pb-0">
                          {/* dot */}
                          <span className={`absolute -left-[7px] top-0.5 w-3 h-3 rounded-full border-2 border-white ${isLast ? "bg-[#E8192C]" : "bg-gray-300"}`} />
                          <div className="font-[Montserrat]">
                            <p className={`text-xs font-bold ${isLast ? "text-[#E8192C]" : "text-gray-700"}`}>
                              {labelMap[entry.status] ?? entry.status}
                            </p>
                            {(isFirst || !sameDay) && (
                              <p className="text-[10px] text-gray-400">{date}</p>
                            )}
                            <p className="text-[10px] text-gray-400">{time}</p>
                          </div>
                        </li>
                      );
                    })}
                  </ol>
                )}
              </div>

              {/* WhatsApp quick link */}
              <a
                href={`https://wa.me/${(([r]) => r.startsWith("0") ? "234" + r.slice(1) : r.startsWith("234") ? r : "234" + r)([selected.customer_phone.replace(/\D/g, "")])}?text=${encodeURIComponent(
                  `Hi ${selected.customer_name}! Your O'chel order #${selected.id.slice(0, 8).toUpperCase()} is now: *${labelMap[selected.status]}*.`
                )}`}
                target="_blank" rel="noopener noreferrer"
                className="flex items-center justify-center gap-2 bg-green-500 hover:bg-green-600 text-white py-2.5 rounded-xl font-bold font-[Montserrat] text-sm transition-colors"
              >
                Send WhatsApp Update
              </a>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
