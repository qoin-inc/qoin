import { createClient } from '@supabase/supabase-js';
import { NextResponse } from 'next/server';
import { isStagingInviteTarget } from '@/lib/stagingInviteTarget';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const json = (body: Record<string, unknown>, status = 200) => NextResponse.json(body, {
  status, headers: { 'Cache-Control': 'no-store' },
});
const POST_SELECT = 'id, neighborhood_id, user_auth_id, nickname, title, content, location_info, image_url, category, created_at, neighborhoods(name, lat, lng)';

export async function GET(request: Request) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
  const secret = process.env.SUPABASE_SECRET_KEY || '';
  if (!secret || !isStagingInviteTarget(url, process.env.STAGING_SUPABASE_PROJECT_REF || '')) {
    return json({ error: '検証環境の設定を確認できません。' }, 503);
  }
  const token = request.headers.get('authorization')?.match(/^Bearer\s+(.+)$/i)?.[1] || '';
  if (!token) return json({ error: 'LINEログインを確認できません。' }, 401);
  const admin = createClient(url, secret, { auth: { autoRefreshToken: false, persistSession: false } });
  const { data, error: authError } = await admin.auth.getUser(token);
  const user = data.user;
  if (authError || !user?.id || user.app_metadata?.eltown_line_channel_id !== '2009700969'
    || !/^U[0-9a-f]{32}$/i.test(String(user.app_metadata?.eltown_line_user_id || ''))) {
    return json({ error: '検証用LINEログインを確認できません。' }, 401);
  }

  try {
    const { data: rosters, error: rosterError } = await admin.from('resident_rosters')
      .select('id,withdrawal_status')
      .or(`user_auth_id.eq.${user.id},family_user_auth_id_1.eq.${user.id},family_user_auth_id_2.eq.${user.id}`)
      .order('id', { ascending: false }).limit(20);
    if (rosterError) throw rosterError;
    const activeRoster = rosters?.find((row) => row.withdrawal_status !== 'withdrawn');
    if (!activeRoster) return json({ error: '会員連携が確認できません。' }, 403);

    const before = new URL(request.url).searchParams.get('before');
    if (before && (before.length > 40 || Number.isNaN(Date.parse(before)))) {
      return json({ error: '日時を確認してください。' }, 400);
    }
    let postsQuery = admin.from('public_posts').select(POST_SELECT)
      .order('created_at', { ascending: false }).limit(before ? 1000 : 100);
    if (before) postsQuery = postsQuery.lt('created_at', before);
    const [postsResult, townsResult] = await Promise.all([
      postsQuery,
      before ? Promise.resolve(null) : admin.from('neighborhoods').select('id,name,lat,lng')
        .not('lat', 'is', null).not('lng', 'is', null),
    ]);
    if (postsResult.error) throw postsResult.error;
    if (townsResult?.error) throw townsResult.error;
    return json({ posts: postsResult.data || [], neighborhoods: townsResult?.data || [] });
  } catch (error) {
    console.error('[portal-data] read failed', { message: String((error as Error)?.message || 'unknown') });
    return json({ error: 'マイel-townの情報を取得できませんでした。' }, 503);
  }
}
