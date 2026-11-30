import { randomBytes } from 'node:crypto';
import { one, transaction } from './db.js';
import { AppError } from './errors.js';
import { digest } from './identity.js';
import { id, phone } from './validation.js';
import { canonicalChat } from './whatsapp-config.js';

export function partnerPilotSettings(env, dispatch) {
  if (env.PARTNER_PILOT_ENABLED !== '1') return null;
  const number = phone.safeParse(env.PILOT_WHATSAPP_NUMBER).data;
  const sessionId = id.safeParse(env.PILOT_OPENWA_SESSION_ID).data;
  const webhookSecret = env.PILOT_OPENWA_WEBHOOK_SECRET || '';
  const groupLink = env.PILOT_WHATSAPP_GROUP_LINK || '';
  const groupLabel = env.PILOT_WHATSAPP_GROUP_LABEL?.trim() || 'Grup Uji Penjahit';
  if (!number || !sessionId || webhookSecret.length < 32 || groupLabel.length > 80 ||
      !/^https:\/\/chat\.whatsapp\.com\/[A-Za-z0-9_-]{10,100}$/.test(groupLink)) {
    throw new Error('The partner pilot requires its own number, session, secret, and WhatsApp group link.');
  }
  if (sessionId === dispatch.sessionId || webhookSecret === dispatch.webhookSecret) {
    throw new Error('The partner pilot must use a separate OpenWA session and webhook secret.');
  }
  const lookupKey = env.PILOT_OPENWA_LOOKUP_KEY || '';
  const lookupUrl = env.PILOT_OPENWA_LOOKUP_URL || '';
  if (Boolean(lookupKey) !== Boolean(lookupUrl)) throw new Error('Pilot phone lookup requires a URL and a read-only key.');
  let lookupOrigin;
  if (lookupUrl) {
    const url = new URL(lookupUrl);
    if (!['http:','https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
      throw new Error('Pilot phone lookup URL must be a gateway origin.');
    }
    lookupOrigin = url.origin;
  }
  return { number, sessionId, webhookSecret, groupLink, groupLabel, groupDigest:digest(groupLink), lookupOrigin, lookupKey };
}

export function pilotEnrollment(pool, settings, actor) {
  return one(pool, `SELECT id,name,phone,withdrawn_at,code_digest,proof_session_digest,proof_expires_at,proof_received_at,verified_at,
    approved_group_digest,approved_at,joined_at,revision FROM partner_pilot_enrollments
    WHERE pilot_id=$1 AND user_id=$2`, [settings.sessionId,actor.id]);
}

export async function beginPilotProof(pool, settings, actor, sessionDigest, input) {
  const code = randomBytes(12).toString('hex');
  const row = await one(pool, `INSERT INTO partner_pilot_enrollments
    (pilot_id,user_id,name,phone,code_digest,proof_session_digest,proof_created_at,proof_expires_at)
    VALUES ($1,$2,$3,$4,$5,$6,now(),now()+interval '15 minutes')
    ON CONFLICT (pilot_id,user_id) DO UPDATE SET name=EXCLUDED.name,phone=EXCLUDED.phone,
      consented_at=now(),withdrawn_at=NULL,business_id=NULL,code_digest=EXCLUDED.code_digest,
      proof_session_digest=EXCLUDED.proof_session_digest,proof_created_at=EXCLUDED.proof_created_at,
      proof_expires_at=EXCLUDED.proof_expires_at,proof_received_at=NULL,verified_at=NULL,approved_at=NULL,
      approved_group_digest=NULL,joined_at=NULL,revision=partner_pilot_enrollments.revision+1,updated_at=now()
    WHERE partner_pilot_enrollments.withdrawn_at IS NOT NULL OR partner_pilot_enrollments.verified_at IS NULL
      OR partner_pilot_enrollments.phone<>EXCLUDED.phone RETURNING id`,
    [settings.sessionId,actor.id,input.name,input.phone,digest(code),sessionDigest]);
  if (!row) throw new AppError(409,'INVALID_TEST_INVITATION','Nomor ini sudah terverifikasi. Buka kembali halaman pilot.');
  return code;
}

async function resolveProofPhone(settings, chat) {
  if (chat.endsWith('@c.us')) return chat.slice(0,-5);
  if (!settings.lookupOrigin) return null;
  try {
    const path = `/api/sessions/${settings.sessionId}/contacts/${encodeURIComponent(chat)}/phone`;
    const response = await fetch(settings.lookupOrigin + path, {
      headers:{'X-API-Key':settings.lookupKey}, redirect:'error', signal:AbortSignal.timeout(5000)
    });
    if (!response.ok) throw new Error('Lookup refused');
    const result = await response.json();
    return result.contactId === chat && /^[1-9]\d{7,14}$/.test(result.phone ?? '') ? result.phone : null;
  } catch {
    throw new AppError(503,'PILOT_LOOKUP_UNAVAILABLE','Phone verification is temporarily unavailable.');
  }
}

export async function recordPilotProof(pool, settings, event) {
  if (event?.event !== 'message.received') return;
  const { chatId, from, fromMe, type, body, timestamp } = event.data;
  const chat = canonicalChat(chatId);
  if (fromMe !== false || type !== 'text' || !chat || chat.endsWith('@g.us') || chat !== canonicalChat(from)) return;
  const proof = typeof body === 'string' && /^MERAJUT PILOT ([a-f0-9]{24})$/i.exec(body.trim());
  if (!proof || !Number.isSafeInteger(timestamp) || Math.abs(Date.now()-timestamp*1000) > 15*60_000) return;
  const args = [settings.sessionId,digest(proof[1].toLowerCase()),new Date(timestamp*1000)];
  const pending = `pilot_id=$1 AND code_digest=$2 AND proof_expires_at>now()
    AND $3>=date_trunc('second',proof_created_at) AND withdrawn_at IS NULL AND proof_received_at IS NULL`;
  const candidate = await one(pool, `SELECT phone FROM partner_pilot_enrollments WHERE ${pending}`, args);
  if (!candidate || await resolveProofPhone(settings,chat) !== candidate.phone) return;
  await pool.query(`UPDATE partner_pilot_enrollments SET proof_received_at=now()
    WHERE ${pending} AND phone=$4`, [...args,candidate.phone]);
}

export async function confirmPilotProof(pool, settings, actor, sessionDigest) {
  let row;
  try {
    row = await one(pool, `UPDATE partner_pilot_enrollments SET verified_at=now(),code_digest=NULL,
      proof_session_digest=NULL,proof_created_at=NULL,proof_expires_at=NULL,proof_received_at=NULL,
      revision=revision+1,updated_at=now() WHERE pilot_id=$1 AND user_id=$2 AND proof_session_digest=$3
      AND proof_received_at IS NOT NULL AND proof_expires_at>now() AND withdrawn_at IS NULL RETURNING id`,
    [settings.sessionId,actor.id,sessionDigest]);
  } catch (error) {
    if (error.constraint !== 'partner_pilot_verified_phone') throw error;
    throw new AppError(409,'INVALID_TEST_INVITATION','Nomor ini sedang terdaftar untuk pilot. Hubungi admin jika Anda pemilik nomor tersebut.');
  }
  if (!row) throw new AppError(409,'INVALID_TEST_INVITATION','Bukti belum diterima atau kedaluwarsa. Kirim kode dari nomor dan sesi pendaftaran.');
}

export async function withdrawPilot(pool, settings, actor) {
  await pool.query(`UPDATE partner_pilot_enrollments SET withdrawn_at=now(), code_digest=NULL,proof_session_digest=NULL,
    proof_created_at=NULL,proof_expires_at=NULL,proof_received_at=NULL,verified_at=NULL,approved_at=NULL,
    approved_group_digest=NULL,joined_at=NULL,business_id=NULL,revision=revision+1,updated_at=now()
    WHERE pilot_id=$1 AND user_id=$2 AND withdrawn_at IS NULL`, [settings.sessionId,actor.id]);
}

export async function pilotEnrollmentsForAdmin(pool, settings, filter = '') {
  return (await pool.query(`SELECT e.id,e.name,e.phone,e.verified_at,e.approved_group_digest,e.approved_at,e.joined_at,
    e.revision,e.business_id,coalesce(matches.items,'[]'::jsonb) AS businesses
    FROM partner_pilot_enrollments e LEFT JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_object('id',b.id,'name',b.name) ORDER BY b.name,b.id) AS items
      FROM businesses b WHERE b.whatsapp=e.phone AND e.verified_at IS NOT NULL
    ) matches ON true
    WHERE e.pilot_id=$1 AND e.withdrawn_at IS NULL AND ($2='' OR strpos(lower(e.name),lower($2))>0)
    ORDER BY (e.verified_at IS NOT NULL AND e.approved_group_digest IS DISTINCT FROM $3) DESC,e.updated_at DESC,e.id LIMIT 100`,
  [settings.sessionId,filter,settings.groupDigest])).rows;
}

export function pilotInvitationStatus(enrollment, settings) {
  if (enrollment.withdrawn_at) return 'Persetujuan dicabut';
  if (!enrollment.verified_at) return 'Menunggu verifikasi nomor';
  if (enrollment.approved_group_digest !== settings.groupDigest) return 'Menunggu undangan admin';
  return enrollment.joined_at ? 'Bergabung' : 'Undangan tersedia';
}

export function reviewPilotEnrollment(pool, settings, actor, enrollmentId, input) {
  return transaction(pool, async db => {
    const args = [settings.sessionId,enrollmentId,input.revision,settings.groupDigest];
    const row = input.action === 'approve'
      ? await one(db, `UPDATE partner_pilot_enrollments e SET approved_at=now(),approved_group_digest=$4,
          joined_at=NULL,business_id=$5,revision=revision+1,updated_at=now()
          WHERE pilot_id=$1 AND id=$2 AND revision=$3 AND verified_at IS NOT NULL AND withdrawn_at IS NULL
            AND approved_group_digest IS DISTINCT FROM $4
            AND ($5::uuid IS NULL OR EXISTS(SELECT 1 FROM businesses b WHERE b.id=$5 AND b.whatsapp=e.phone)) RETURNING id`,
        [...args,input.businessId || null])
      : await one(db, `UPDATE partner_pilot_enrollments SET joined_at=now(),revision=revision+1,updated_at=now()
          WHERE pilot_id=$1 AND id=$2 AND revision=$3 AND approved_group_digest=$4 AND withdrawn_at IS NULL
            AND joined_at IS NULL RETURNING id`, args);
    if (!row) throw new AppError(409,'INVALID_TEST_INVITATION','Pendaftaran atau status grup telah berubah. Muat ulang daftar pilot.');
    await db.query('INSERT INTO operator_events(actor_id,action,target_id) VALUES ($1,$2,$3)',
      [actor.id,input.action === 'approve' ? 'PILOT_INVITATION_APPROVED' : 'PILOT_MEMBERSHIP_CONFIRMED',row.id]);
  });
}
