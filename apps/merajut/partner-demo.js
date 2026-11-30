import { one, transaction } from './db.js';
import { AppError, found } from './errors.js';
import { digest, token } from './identity.js';
import { isFixtureEnvironment } from './environment.js';

export const demoGroup = 'Grup Uji Penjahit';
const validToken = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

export function partnerDemoEnabled(env = process.env) {
  return env.PARTNER_DEMO_ENABLED === '1' || (env.PARTNER_DEMO_ENABLED !== '0' && isFixtureEnvironment(env));
}

export async function demoContact(pool, participantToken) {
  if (!validToken(participantToken)) return null;
  return one(pool, `SELECT id,name,expires_at,queued_at,delivered_at,accepted_at,cancelled_at FROM partner_demo_contacts
    WHERE participant_digest=$1 AND expires_at>now() AND participant_closed_at IS NULL`, [digest(participantToken)]);
}

export async function startPartnerDemo(pool, participantToken) {
  if (await demoContact(pool, participantToken)) return participantToken;
  const secret = token();
  await pool.query(`INSERT INTO partner_demo_contacts (name,participant_digest,queued_at)
    VALUES ('Penjahit demo',$1,now())`, [digest(secret)]);
  return secret;
}

export async function saveDemoContact(pool, actor, { name = 'Penjahit uji', businessId = null }) {
  return transaction(pool, async db => {
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,15005))', [actor.id]);
    if (businessId) found(await one(db, 'SELECT id FROM businesses WHERE id=$1 FOR KEY SHARE', [businessId]));
    const existing = await one(db, `SELECT id FROM partner_demo_contacts
      WHERE created_by=$1 AND business_id IS NOT DISTINCT FROM $2::uuid AND expires_at>now() AND cancelled_at IS NULL
        AND (($2::uuid IS NULL AND lower(name)=lower($3))
          OR ($2::uuid IS NOT NULL AND accepted_at IS NULL AND participant_closed_at IS NULL))`, [actor.id,businessId,name]);
    if (existing) return {id:existing.id, existing:true};
    const created = await one(db, `INSERT INTO partner_demo_contacts (created_by,name,business_id)
      VALUES ($1,$2,$3) RETURNING id`, [actor.id,name,businessId]);
    return {id:created.id, existing:false};
  });
}

export async function demoContactsForAdmin(pool, actor) {
  return (await pool.query(`SELECT c.id,c.name,c.participant_digest IS NOT NULL AS paired,c.queued_at,c.delivered_at,
    c.accepted_at,c.cancelled_at,c.expires_at,b.name AS business_name FROM partner_demo_contacts c
    LEFT JOIN businesses b ON b.id=c.business_id WHERE c.created_by=$1
    ORDER BY c.created_at DESC,c.id LIMIT 100`, [actor.id])).rows;
}

export function publicDemoActivity(pool) {
  return one(pool, `SELECT count(*)::int AS started,count(accepted_at)::int AS joined,
    round(avg(extract(epoch FROM accepted_at-created_at)))::int AS seconds
    FROM partner_demo_contacts WHERE created_by IS NULL AND expires_at>now()`);
}

export async function demoContactForAdmin(pool, actor, id) {
  return found(await one(pool, `SELECT c.id,c.name,c.participant_digest IS NOT NULL AS paired,c.queued_at,c.delivered_at,
    c.accepted_at,c.cancelled_at,c.expires_at,c.business_id,b.name AS business_name FROM partner_demo_contacts c
    LEFT JOIN businesses b ON b.id=c.business_id WHERE c.created_by=$1 AND c.id=$2`, [actor.id,id]));
}

export async function createDemoPairing(pool, actor, id) {
  const secret = token();
  const row = await one(pool, `UPDATE partner_demo_contacts SET pairing_digest=$3,
    pairing_expires_at=least(expires_at,now()+interval '1 hour')
    WHERE id=$1 AND created_by=$2 AND participant_digest IS NULL AND expires_at>now() AND cancelled_at IS NULL RETURNING id`,
    [id,actor.id,digest(secret)]);
  if (!row) throw new AppError(409,'INVALID_TEST_INVITATION','Kontak ini sudah terhubung atau tidak lagi aktif.');
  return secret;
}

export async function activeDemoPairing(pool, actor, id, secret) {
  if (!validToken(secret)) return false;
  return Boolean(await one(pool, `SELECT id FROM partner_demo_contacts WHERE id=$1 AND created_by=$2 AND pairing_digest=$3
    AND pairing_expires_at>now() AND expires_at>now() AND cancelled_at IS NULL`, [id,actor.id,digest(secret)]));
}

export async function claimDemoPairing(pool, pairingToken) {
  const secret = token();
  const row = validToken(pairingToken) && await one(pool, `UPDATE partner_demo_contacts
    SET pairing_digest=NULL,pairing_expires_at=NULL,participant_digest=$2
    WHERE pairing_digest=$1 AND pairing_expires_at>now() AND expires_at>now()
      AND participant_digest IS NULL AND cancelled_at IS NULL RETURNING id`, [digest(pairingToken),digest(secret)]);
  if (!row) throw new AppError(409,'INVALID_TEST_INVITATION','Tautan peserta telah dipakai atau kedaluwarsa.');
  return secret;
}

export async function queueDemoInvitation(pool, actor, id) {
  const row = await one(pool, `UPDATE partner_demo_contacts SET queued_at=coalesce(queued_at,now())
    WHERE id=$1 AND created_by=$2 AND expires_at>now() AND cancelled_at IS NULL RETURNING id`, [id,actor.id]);
  if (!row) throw new AppError(409,'INVALID_TEST_INVITATION','Kontak uji tidak lagi aktif.');
}

export async function cancelDemoInvitation(pool, actor, id) {
  const row = await one(pool, `UPDATE partner_demo_contacts SET cancelled_at=coalesce(cancelled_at,now()),
    pairing_digest=NULL,pairing_expires_at=NULL WHERE id=$1 AND created_by=$2 AND accepted_at IS NULL AND expires_at>now()
    RETURNING id`, [id,actor.id]);
  if (!row) throw new AppError(409,'INVALID_TEST_INVITATION','Undangan sudah diterima atau tidak tersedia.');
}

export async function acceptDemoInvitation(pool, participantToken) {
  const row = validToken(participantToken) && await one(pool, `UPDATE partner_demo_contacts SET accepted_at=coalesce(accepted_at,now())
    WHERE participant_digest=$1 AND expires_at>now() AND delivered_at IS NOT NULL AND cancelled_at IS NULL
      AND participant_closed_at IS NULL RETURNING id`, [digest(participantToken)]);
  if (!row) throw new AppError(409,'INVALID_TEST_INVITATION','Undangan simulasi belum tersedia. Muat ulang atau mulai demo baru.');
}

export async function closePartnerDemo(pool, participantToken) {
  if (!validToken(participantToken)) return;
  await pool.query(`UPDATE partner_demo_contacts SET participant_closed_at=now()
    WHERE participant_digest=$1 AND participant_closed_at IS NULL`, [digest(participantToken)]);
}

export async function deliverDemoInvitation(pool) {
  // Delivery is local. Claiming the row and placing the invitation in the browser inbox are one write.
  const row = await one(pool, `WITH pending AS (
    SELECT id FROM partner_demo_contacts WHERE expires_at>now() AND queued_at IS NOT NULL
      AND delivered_at IS NULL AND cancelled_at IS NULL ORDER BY queued_at,id FOR UPDATE SKIP LOCKED LIMIT 1
  ) UPDATE partner_demo_contacts c SET delivered_at=now() FROM pending WHERE c.id=pending.id RETURNING c.id`);
  return Boolean(row);
}

export function demoInvitationStatus(contact) {
  if (contact.accepted_at) return 'Bergabung dalam simulasi';
  if (contact.cancelled_at) return 'Dibatalkan';
  if (contact.expires_at <= new Date()) return 'Kedaluwarsa';
  if (contact.delivered_at) return 'Diterima simulator';
  if (contact.queued_at) return 'Dalam antrean';
  return 'Belum diundang';
}
