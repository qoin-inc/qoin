import { createClient } from '@supabase/supabase-js';
import { randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import { isStagingInviteTarget } from '@/lib/stagingInviteTarget';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const json = (body: Record<string, unknown>, status = 200) => NextResponse.json(body, {
  status, headers: { 'Cache-Control': 'no-store' },
});
const POST_SELECT = 'id, neighborhood_id, user_auth_id, nickname, title, content, location_info, image_url, category, created_at, neighborhoods(name, lat, lng)';
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/avif', 'image/heic', 'image/heif']);
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const isPostId = (value: string) => /^[1-9][0-9]{0,18}$/.test(value)
  && BigInt(value) <= BigInt('9223372036854775807');

async function portalAccess(request: Request) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
  const secret = process.env.SUPABASE_SECRET_KEY || '';
  if (!secret || !isStagingInviteTarget(url, process.env.STAGING_SUPABASE_PROJECT_REF || '')) {
    return { error: json({ error: '検証環境の設定を確認できません。' }, 503) };
  }
  const token = request.headers.get('authorization')?.match(/^Bearer\s+(.+)$/i)?.[1] || '';
  if (!token) return { error: json({ error: 'LINEログインを確認できません。' }, 401) };
  const admin = createClient(url, secret, { auth: { autoRefreshToken: false, persistSession: false } });
  const { data, error: authError } = await admin.auth.getUser(token);
  const user = data.user;
  if (authError || !user?.id || user.app_metadata?.eltown_line_channel_id !== '2009700969'
    || !/^U[0-9a-f]{32}$/i.test(String(user.app_metadata?.eltown_line_user_id || ''))) {
    return { error: json({ error: '検証用LINEログインを確認できません。' }, 401) };
  }

  const { data: rosters, error: rosterError } = await admin.from('resident_rosters')
    .select('neighborhood_id,status,withdrawal_status,user_auth_id,family_user_auth_id_1,family_user_auth_id_2,family_withdrawal_status_1,family_withdrawal_status_2')
    .or(`user_auth_id.eq.${user.id},family_user_auth_id_1.eq.${user.id},family_user_auth_id_2.eq.${user.id}`)
    .not('neighborhood_id', 'is', null).order('id', { ascending: false }).limit(20);
  if (rosterError) throw rosterError;
  // Use the same membership as the resident screen, then check the linked family member.
  const roster = rosters?.find((row) => row.withdrawal_status !== 'withdrawn' && row.status !== 'withdrawn');
  const activeMember = roster && (
    roster.user_auth_id === user.id
    || (roster.family_user_auth_id_1 === user.id && roster.family_withdrawal_status_1 !== 'withdrawn')
    || (roster.family_user_auth_id_2 === user.id && roster.family_withdrawal_status_2 !== 'withdrawn')
  );
  if (!activeMember || !roster) return { error: json({ error: '会員連携が確認できません。' }, 403) };
  return { admin, userId: user.id, townId: roster.neighborhood_id };
}

export async function GET(request: Request) {
  try {
    const access = await portalAccess(request);
    if (access.error) return access.error;
    const { admin } = access;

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

export async function POST(request: Request) {
  try {
    const access = await portalAccess(request);
    if (access.error) return access.error;
    const { admin, userId, townId } = access;

    const form = await request.formData().catch(() => null);
    const id = form?.get('id') ?? '';
    const category = form?.get('category');
    const nickname = form?.get('nickname');
    const title = form?.get('title');
    const content = form?.get('content');
    const location = form?.get('location') ?? '';
    const image = form?.get('image');
    if (!form || typeof id !== 'string' || (id && !isPostId(id))
      || (category !== 'food' && category !== 'sight')
      || typeof nickname !== 'string' || !nickname.trim()
      || typeof title !== 'string' || !title.trim()
      || typeof content !== 'string' || !content.trim()
      || typeof location !== 'string') {
      return json({ error: '投稿内容を確認してください。' }, 400);
    }
    if (image != null && (typeof image === 'string' || !IMAGE_TYPES.has(image.type)
      || image.size === 0 || image.size > MAX_IMAGE_BYTES)) {
      return json({ error: '対応する画像を4MB以下で選択してください。' }, 400);
    }

    const posts = admin.from('public_posts');
    if (id && image) {
      const existing = await posts.select('id').eq('id', id)
        .eq('user_auth_id', userId).eq('neighborhood_id', townId).maybeSingle();
      if (existing.error) throw existing.error;
      if (!existing.data) return json({ error: '編集できる投稿が見つかりません。' }, 404);
    }

    const storage = admin.storage.from('attachments');
    let imagePath: string | undefined;
    let imageUrl: string | undefined;
    if (image) {
      imagePath = `portal/${townId}/${randomUUID()}.${image.type.split('/')[1]}`;
      const upload = await storage.upload(imagePath, image, { contentType: image.type });
      if (upload.error) {
        console.error('[portal-data] image upload failed', upload.error.message);
        return json({ error: '写真を保存できませんでした。' }, 503);
      }
      imageUrl = storage.getPublicUrl(imagePath).data.publicUrl;
    }

    const post = {
      category, nickname, title, content, location_info: location,
      ...(imageUrl ? { image_url: imageUrl } : {}),
    };
    // On create, derive ownership from the session. On edit, preserve the original author and town.
    const saved = id
      ? await posts.update(post).eq('id', id).eq('user_auth_id', userId).eq('neighborhood_id', townId)
        .select('id').maybeSingle()
      : await posts.insert({ ...post, user_auth_id: userId, neighborhood_id: townId });
    const missing = id && !saved.error && !saved.data;
    // Only remove the upload if the database explicitly rejected or did not match the write.
    if (imagePath && (missing || (saved.error && saved.status >= 400 && saved.status < 500))) {
      const removed = await storage.remove([imagePath]);
      if (removed.error) console.error('[portal-data] image cleanup failed', removed.error.message);
    }
    if (saved.error) throw saved.error;
    if (missing) return json({ error: '編集できる投稿が見つかりません。' }, 404);
    return json({ saved: true }, id ? 200 : 201);
  } catch (error) {
    console.error('[portal-data] save failed', { message: String((error as Error)?.message || 'unknown') });
    return json({ error: '投稿を保存できませんでした。' }, 503);
  }
}

export async function DELETE(request: Request) {
  try {
    const access = await portalAccess(request);
    if (access.error) return access.error;
    const { admin, userId, townId } = access;
    const id = new URL(request.url).searchParams.get('id') || '';
    if (!isPostId(id)) return json({ error: '削除する投稿を確認してください。' }, 400);

    const { data, error } = await admin.from('public_posts').delete().eq('id', id)
      .eq('user_auth_id', userId).eq('neighborhood_id', townId).select('id').maybeSingle();
    if (error) throw error;
    if (!data) return json({ error: '削除できる投稿が見つかりません。' }, 404);
    return json({ deleted: true });
  } catch (error) {
    console.error('[portal-data] delete failed', { message: String((error as Error)?.message || 'unknown') });
    return json({ error: '投稿を削除できませんでした。' }, 503);
  }
}
