import { one } from './db.js';
import { id } from './validation.js';

const sorted = values => [...new Set(values)].sort();
const sameChats = (a, b) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));

export function openwaScopeSettings(env, settings) {
  if (settings.mode !== 'openwa' || !env.OPENWA_SCOPE_ADMIN_KEY) return null;
  const keyId = id.safeParse(env.OPENWA_SCOPE_KEY_ID).data;
  const receiptId = id.safeParse(env.OPENWA_SCOPE_RECEIPT_WEBHOOK_ID).data;
  const inboundId = id.safeParse(env.OPENWA_SCOPE_INBOUND_WEBHOOK_ID).data;
  if (!keyId || !receiptId || !inboundId || receiptId === inboundId || !settings.groupChatId ||
      env.OPENWA_SCOPE_ADMIN_KEY === settings.apiKey) {
    throw new Error('OpenWA scope sync requires its own key, the scoped send key, two webhooks, and the configured group.');
  }
  return { key:env.OPENWA_SCOPE_ADMIN_KEY,keyId,receiptId,inboundId };
}

async function request(settings, scope, path, body) {
  const response = await fetch(settings.baseUrl+'/api'+path, {
    method:body ? 'PUT' : 'GET', redirect:'error', signal:AbortSignal.timeout(5000),
    headers:{'X-API-Key':scope.key,...(body ? {'Content-Type':'application/json'} : {})},
    body:body && JSON.stringify(body)
  });
  if (!response.ok) throw Object.assign(new Error('OpenWA scope request failed.'),{code:'OPENWA_SCOPE_'+response.status});
  return response.json();
}

function scopedHook(hook, events, chats) {
  const conditions = hook.filters?.conditions;
  const matches = Array.isArray(conditions) && conditions.filter(condition => condition.field === 'chatId');
  if (!hook.active || !Array.isArray(hook.events) || !sameChats(hook.events,events) ||
      !matches || matches.length !== 1 || matches[0].operator !== 'is' || !Array.isArray(matches[0].value)) {
    throw new Error('OpenWA scope sync requires an active, chat-filtered Merajut webhook.');
  }
  if (sameChats(matches[0].value,chats)) return null;
  return { filters:{ ...hook.filters,conditions:conditions.map(condition =>
    condition === matches[0] ? {...condition,value:chats} : condition) } };
}

export function openwaScopeSynchronizer(pool, settings, scope) {
  const sessionPath = '/sessions/'+encodeURIComponent(settings.sessionId);
  const keyPath = '/auth/api-keys/'+scope.keyId;
  const lookupAfter = new Map();
  let previous = '';
  let refreshAfter = 0;

  return async function sync() {
    const now = Date.now();
    const { rows } = await pool.query(`SELECT p.id,p.chat_id,p.sender_alias,p.version FROM whatsapp_dispatch_permissions p
      JOIN businesses b ON b.id=p.business_id WHERE p.mode='openwa' AND p.session_id=$1 AND p.channel='partner'
      AND p.revoked_at IS NULL AND p.chat_id=b.whatsapp||'@c.us' ORDER BY p.granted_at,p.id`, [settings.sessionId]);
    const current = new Set(rows.map(row => row.chat_id));
    for (const chat of lookupAfter.keys()) if (!current.has(chat)) lookupAfter.delete(chat);
    const candidate = rows.find(row => !row.sender_alias && (lookupAfter.get(row.chat_id) || 0) <= now);
    if (candidate) {
      const number = candidate.chat_id.slice(0,-5);
      lookupAfter.set(candidate.chat_id,now+60_000);
      try {
        const contact = await request(settings,scope,sessionPath+'/contacts/'+encodeURIComponent(number)+'/lid');
        if (contact.number === number && typeof contact.lid === 'string' && /^\d+@lid$/.test(contact.lid)) {
          const saved = await one(pool, `UPDATE whatsapp_dispatch_permissions SET sender_alias=$4
            WHERE id=$1 AND chat_id=$2 AND version=$3 AND revoked_at IS NULL AND sender_alias IS NULL RETURNING sender_alias`,
          [candidate.id,candidate.chat_id,candidate.version,contact.lid]);
          candidate.sender_alias = saved?.sender_alias;
        }
      } catch (error) {
        // An unavailable alias lookup never substitutes a number for a privacy ID.
        if (error.code !== '23505' && !String(error.code || '').startsWith('OPENWA_SCOPE_') &&
            !['TypeError','TimeoutError','AbortError'].includes(error.name)) throw error;
      }
    }
    const chats = sorted([settings.groupChatId,...rows.flatMap(row => [row.chat_id,row.sender_alias]).filter(Boolean)]);
    const callbacks = sorted([...chats,...rows.map(row => row.chat_id.replace(/@c\.us$/,'@s.whatsapp.net'))]);
    const fingerprint = JSON.stringify(chats);
    if (fingerprint === previous && now < refreshAfter) return;
    const receiptPath = sessionPath+'/webhooks/'+scope.receiptId;
    const inboundPath = sessionPath+'/webhooks/'+scope.inboundId;
    const [sendKey,receipt,inbound] = await Promise.all([keyPath,receiptPath,inboundPath].map(path => request(settings,scope,path)));
    if (sendKey.role !== 'operator' || sendKey.keyPrefix !== settings.apiKey.slice(0,12) ||
        !Array.isArray(sendKey.allowedSessions) || !sameChats(sendKey.allowedSessions,[settings.sessionId]) ||
        !Array.isArray(sendKey.allowedChats) || !sendKey.allowedChats.length) {
      throw new Error('OpenWA scope sync requires the current chat-scoped operator key.');
    }
    if (receipt.url !== inbound.url || !receipt.url?.endsWith('/webhooks/openwa') ||
        receipt.sessionId !== settings.sessionId || inbound.sessionId !== settings.sessionId) {
      throw new Error('OpenWA scope sync requires the current private Merajut subscriptions.');
    }
    const receiptPatch = scopedHook(receipt,['message.ack','message.failed'],callbacks);
    const inboundPatch = scopedHook(inbound,['message.received'],callbacks);
    if (receiptPatch) await request(settings,scope,receiptPath,receiptPatch);
    if (inboundPatch) await request(settings,scope,inboundPath,inboundPatch);
    if (!sameChats(sendKey.allowedChats,chats)) await request(settings,scope,keyPath,{allowedChats:chats});
    previous = fingerprint;
    refreshAfter = now+60_000;
  };
}
