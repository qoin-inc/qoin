import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { isStagingInviteTarget } from "@/lib/stagingInviteTarget";

const lineAccessToken = process.env.LINE_CHANNEL_ACCESS_TOKEN || process.env.LINE_MESSAGING_CHANNEL_ACCESS_TOKEN || "";

const baseRosterSelect = "user_auth_id,family_user_auth_id_1,family_user_auth_id_2,withdrawal_status";
const lineRosterSelect = `${baseRosterSelect},line_user_id,family_line_user_id_1,family_line_user_id_2`;

const categoryLabel = (category?: string) => {
  if (category === "live") return "Web会議";
  if (category === "event") return "イベント";
  if (category === "assembly") return "総会通知";
  if (category === "notice" || category === "info") return "連絡";
  return "電子回覧板";
};

const isLineUserId = (value?: string | null) => /^U[0-9a-f]{32}$/i.test(String(value || ""));

const normalizeLineUserId = (value?: string | null) => {
  const raw = String(value || "").trim();
  if (!isLineUserId(raw)) return "";
  return `U${raw.slice(1)}`;
};

const maskLineUserId = (value: string) => `${value.slice(0, 5)}...${value.slice(-4)}`;

const lineSafeImageUrl = (value?: string | null) => {
  const url = String(value || "").trim();
  if (!url) return "";

  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return "";
    if (!/\.(png|jpe?g)$/i.test(parsed.pathname)) return "";
    return url;
  } catch {
    return "";
  }
};

const buildLineMessages = (params: {
  category: string;
  title: string;
  content: string;
  detailUrl: string;
  imageUrl: string;
}) => {
  const label = categoryLabel(params.category);
  const bodyContents = [
    {
      type: "text",
      text: params.title.slice(0, 80),
      size: "lg",
      color: "#111827",
      weight: "bold",
      wrap: true,
    },
    params.content
      ? {
          type: "text",
          text: params.content.slice(0, 280),
          size: "sm",
          color: "#4b5563",
          wrap: true,
          maxLines: 5,
        }
      : null,
    params.imageUrl
      ? {
          type: "image",
          url: params.imageUrl,
          size: "full",
          aspectRatio: "3:4",
          aspectMode: "fit",
          action: {
            type: "uri",
            label: "詳細を開く",
            uri: params.detailUrl,
          },
        }
      : null,
  ].filter(Boolean);
  const bubble: Record<string, any> = {
    type: "bubble",
    body: {
      type: "box",
      layout: "vertical",
      spacing: "md",
      contents: bodyContents,
    },
    footer: {
      type: "box",
      layout: "vertical",
      flex: 0,
      spacing: "sm",
      contents: [
        {
          type: "button",
          style: "primary",
          color: "#58aede",
          action: {
            type: "uri",
            label: "詳細はこちら",
            uri: params.detailUrl,
          },
        },
      ],
    },
  };

  return [
    {
      type: "flex",
      altText: `【${label}】${params.title}`.slice(0, 400),
      contents: bubble,
    },
  ];
};

const logLinePush = (event: string, detail: Record<string, unknown>) => {
  console.info("[line-push]", event, detail);
};

export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => ({}));
  const townId = String(body?.townId ?? "");
  if (!/^[1-9]\d{0,14}$/.test(townId)) {
    return NextResponse.json({ error: "町内会を確認できません。" }, { status: 400 });
  }
  const circularId = body.circularId;
  const title = String(body.title || "お知らせ");
  const category = String(body.category || "circular");
  const content = String(body.content || "");
  const pushEnabled = body.pushEnabled !== false;
  const imageUrl = lineSafeImageUrl(body.imageUrl || body.image_url);

  const token = request.headers.get("authorization")?.match(/^Bearer\s+(\S+)$/i)?.[1];
  if (!token) {
    return NextResponse.json({ error: "役員ログインを確認できません。" }, { status: 401 });
  }
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || "";
  const secret = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || "";
  if (!secret || !isStagingInviteTarget(url, process.env.STAGING_SUPABASE_PROJECT_REF || "")) {
    return NextResponse.json({ error: "検証環境の設定を確認できません。" }, { status: 503 });
  }
  const admin = createClient(url, secret, { auth: { autoRefreshToken: false, persistSession: false } });
  const { data: auth, error: authError } = await admin.auth.getUser(token);
  if (authError || !auth.user?.id) {
    return NextResponse.json({ error: "役員ログインを確認できません。再ログインしてください。" }, { status: 401 });
  }
  const { data: membership, error: membershipError } = await admin.from("neighborhood_admins")
    .select("id").eq("neighborhood_id", townId).eq("admin_auth_id", auth.user.id)
    .eq("status", "active").maybeSingle();
  if (membershipError) {
    logLinePush("membership-query-error", { townId, code: membershipError.code });
    return NextResponse.json({ error: "役員の発信権限を確認できませんでした。" }, { status: 503 });
  }
  if (!membership) {
    return NextResponse.json({ error: "この町内会の発信権限がありません。" }, { status: 403 });
  }

  if (!pushEnabled) {
    logLinePush("skipped", { townId, category, reason: "LINE push is disabled for this publish item" });
    return NextResponse.json({ skipped: true, reason: "LINE push is disabled for this publish item", targets: 0 });
  }

  if (!lineAccessToken || lineAccessToken === "disabled-for-staging") {
    const reason = lineAccessToken ? "LINE push is disabled in staging" : "LINE channel access token is not configured";
    logLinePush("skipped", { townId, category, reason });
    return NextResponse.json({ skipped: true, reason, targets: 0 });
  }

  let missingLineColumns = false;
  let rosters: any[] | null = null;
  let { data: rosterRows, error } = await admin
    .from("resident_rosters")
    .select(lineRosterSelect)
    .eq("neighborhood_id", townId)
    .limit(10000);
  rosters = rosterRows as any[] | null;

  if (error && /line_user_id|family_line_user_id/i.test(String(error.message || ""))) {
    missingLineColumns = true;
    const fallback = await admin
      .from("resident_rosters")
      .select(baseRosterSelect)
      .eq("neighborhood_id", townId)
      .limit(10000);
    rosters = fallback.data as any[] | null;
    error = fallback.error;
  }

  if (error) {
    logLinePush("roster-query-error", { townId, category, message: error.message });
    return NextResponse.json({ error: "LINE通知の送信先を取得できませんでした。" }, { status: 503 });
  }

  const activeRosters = (rosters || []).filter((row: any) => row.withdrawal_status !== "withdrawn");
  const linkedAccounts = Array.from(new Set(
    activeRosters.flatMap((row: any) => [row.user_auth_id, row.family_user_auth_id_1, row.family_user_auth_id_2]).filter(Boolean),
  )).length;
  const targets = Array.from(new Set(
    activeRosters.flatMap((row: any) => [
      row.line_user_id,
      row.family_line_user_id_1,
      row.family_line_user_id_2,
      row.user_auth_id,
      row.family_user_auth_id_1,
      row.family_user_auth_id_2,
    ]).map(normalizeLineUserId).filter(Boolean),
  ));

  if (targets.length === 0) {
    logLinePush("skipped", {
      townId,
      category,
      reason: missingLineColumns ? "LINE user ID columns are not configured" : "No LINE user IDs are registered",
      activeRosters: activeRosters.length,
      linkedAccounts,
      missingLineColumns,
    });
    return NextResponse.json({
      skipped: true,
      reason: missingLineColumns ? "LINE user ID columns are not configured" : "No LINE user IDs are registered",
      targets: 0,
      linkedAccounts,
      missingLineColumns,
    });
  }

  const origin = new URL(request.url).origin;
  const detailUrl = circularId
    ? `${origin}/resident?open=${encodeURIComponent(String(circularId))}`
    : `${origin}/resident${category === "live" ? "?tab=live" : ""}`;
  const messages = buildLineMessages({ category, title, content, detailUrl, imageUrl });

  const results = await Promise.allSettled(targets.map(async (to) => {
    const response = await fetch("https://api.line.me/v2/bot/message/push", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${lineAccessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        to,
        messages,
      }),
    });
    const detail = response.ok ? "" : await response.text().catch(() => "");
    return { ok: response.ok, status: response.status, to: maskLineUserId(to), detail: detail.slice(0, 300) };
  }));

  const sent = results.filter((result) => result.status === "fulfilled" && result.value.ok).length;
  const failed = targets.length - sent;
  const errors = results
    .filter((result): result is PromiseFulfilledResult<{ ok: boolean; status: number; to: string; detail: string }> => result.status === "fulfilled" && !result.value.ok)
    .map((result) => result.value)
    .slice(0, 5);
  const rejected = results.filter((result) => result.status === "rejected").length;

  logLinePush(failed === 0 && rejected === 0 ? "completed" : "completed-with-errors", {
    townId,
    category,
    targets: targets.length,
    linkedAccounts,
    sent,
    failed,
    rejected,
    errors,
  });

  return NextResponse.json({ sent, failed, targets: targets.length, linkedAccounts, errors });
}
