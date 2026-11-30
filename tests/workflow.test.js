import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import pg from 'pg';
import sharp from 'sharp';
import { createApp } from '../apps/merajut/app.js';
import { migrate } from '../apps/merajut/migrate.js';
import { seed, seedEmails } from '../apps/merajut/seed.js';
import { seedWorkday } from '../apps/merajut/demo-workday.js';
import { createInquiry } from '../apps/merajut/inquiries.js';
import { digest, startSession, token } from '../apps/merajut/identity.js';
import { updateDispatch } from '../apps/merajut/dispatch.js';
import { enqueue, messagingMode, processNext, simulator } from '../apps/merajut/outbox.js';
import { normalizeSimulation } from '../apps/merajut/inbound-adapter.js';
import { processInbound } from '../apps/merajut/inbound.js';
import { processAccountMail } from '../apps/merajut/mail.js';
import { midtrans } from '../apps/merajut/payments.js';
import { createServer } from 'node:http';
import { decideQuote, expireQuotes, issueQuote } from '../apps/merajut/quotes.js';
import { retentionSweep } from '../apps/merajut/maintenance.js';
import { dispatchSettings, testGroupInvitation } from '../apps/merajut/whatsapp-config.js';
import { dispatchPanel } from '../apps/merajut/whatsapp-dispatch.js';
import { mockDispatchGateway, openwaGateway } from '../apps/merajut/whatsapp-gateway.js';
import { finishDispatch, processDispatch } from '../apps/merajut/whatsapp-worker.js';
import { processDispatchInbox } from '../apps/merajut/whatsapp-inbox.js';
import { openwaScopeSettings, openwaScopeSynchronizer } from '../apps/merajut/whatsapp-scope.js';
import { deliverDemoInvitation } from '../apps/merajut/partner-demo.js';
import { partnerPilotSettings } from '../apps/merajut/partner-pilot.js';

function browserClient(base) {
  const cookies = new Map();
  return {
    async request(path, { body, status = 200, headers = {}, raw = false } = {}) {
      if (!raw) headers.accept = 'application/json';
      headers.cookie = [...cookies].map(([name, value]) => name + '=' + value).join('; ');
      if (body) {
        headers['content-type'] ??= 'application/json';
        headers.origin ??= base;
        headers['x-csrf-token'] ??= cookies.get('merajut_csrf') ?? '';
      }
      const response = await fetch(base + path, { method: body ? 'POST' : 'GET',
        body: Buffer.isBuffer(body) ? body : body ? JSON.stringify(body) : undefined, headers, redirect: 'manual' });
      for (const item of response.headers.getSetCookie()) {
        const [name, value] = item.split(';')[0].split('=');
        cookies.set(name, value);
      }
      const result = raw === 'bytes' ? Buffer.from(await response.arrayBuffer())
        : raw ? await response.text() : await response.json();
      assert.equal(response.status, status, `${path} returned ${JSON.stringify(result).slice(0, 250)}`);
      return result;
    }
  };
}

test('Live messaging cannot be selected', () => {
  assert.throws(() => messagingMode('live'), /unavailable/);
});

async function isolatedDatabase(t) {
  assert.equal(process.env.MERAJUT_ENV, 'test', 'Run in the isolated test environment documented in README.');
  const schema = 'test_' + randomBytes(12).toString('hex');
  const administration = new pg.Pool();
  await administration.query(`CREATE SCHEMA "${schema}"`);
  const pool = new pg.Pool({ options: '-c search_path=' + schema });
  t.after(async () => {
    await pool.end();
    await administration.query(`DROP SCHEMA "${schema}" CASCADE`);
    await administration.end();
  });

  return {pool,schema};
}

async function serve(t,pool,options) {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  server.on('request',createApp(pool,{origin:base,mode:'simulated',...options}));
  t.after(() => new Promise(resolve=>server.close(resolve)));
  return base;
}

test('website WhatsApp consent synchronizes the scoped send key and signed callback filters', async t => {
  const { pool } = await isolatedDatabase(t);
  await migrate(pool);
  const password = token();
  await seed(pool,password);
  const number = '6281200000165';
  const chat = number+'@c.us';
  const alias = '1234567890165@lid';
  const group = '120000000002@g.us';
  const session = randomUUID();
  const keyId = randomUUID();
  const receiptId = randomUUID();
  const inboundId = randomUUID();
  const sendKey = 'owa_k1_'+token();
  const scopeKey = token();
  const sessionPath = '/api/sessions/'+session;
  const keyPath = '/api/auth/api-keys/'+keyId;
  const receiptPath = sessionPath+'/webhooks/'+receiptId;
  const inboundPath = sessionPath+'/webhooks/'+inboundId;
  const url = 'http://merajut-dispatch-callback:3100/webhooks/openwa';
  const typeFilter = {field:'type',operator:'is',value:['text']};
  const makeHook = (events, extra = []) => ({sessionId:session,url,active:true,events,
    filters:{conditions:[{field:'chatId',operator:'is',value:[group]},...extra]}});
  const resources = new Map([
    [keyPath,{role:'operator',keyPrefix:sendKey.slice(0,12),allowedSessions:[session],allowedChats:[group]}],
    [receiptPath,makeHook(['message.ack','message.failed'])],
    [inboundPath,makeHook(['message.received'],[typeFilter,{field:'fromMe',operator:'is',value:false}])],
    [sessionPath+'/contacts/'+number+'/lid',{number,lid:alias}]
  ]);
  const writes = [];
  const gateway = createServer(async (req,res) => {
    if (req.headers['x-api-key'] !== scopeKey || !resources.has(req.url)) return res.writeHead(403).end();
    if (req.method === 'PUT') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const change = JSON.parse(Buffer.concat(chunks).toString());
      writes.push(req.url);
      Object.assign(resources.get(req.url),change);
    }
    res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(resources.get(req.url)));
  });
  gateway.listen(0,'127.0.0.1');
  await once(gateway,'listening');
  t.after(() => new Promise(resolve => gateway.close(resolve)));
  const settings = dispatchSettings({DISPATCH_WHATSAPP_MODE:'openwa',OPENWA_SESSION_ID:session,
    OPENWA_GROUP_CHAT_ID:group,OPENWA_WEBHOOK_SECRET:token(),OPENWA_API_KEY:sendKey,
    OPENWA_BASE_URL:'http://127.0.0.1:'+gateway.address().port},{worker:true});
  const scope = openwaScopeSettings({OPENWA_SCOPE_ADMIN_KEY:scopeKey,OPENWA_SCOPE_KEY_ID:keyId,
    OPENWA_SCOPE_RECEIPT_WEBHOOK_ID:receiptId,OPENWA_SCOPE_INBOUND_WEBHOOK_ID:inboundId},settings);
  const sync = openwaScopeSynchronizer(pool,settings,scope);
  const { rows:[business] } = await pool.query("UPDATE businesses SET whatsapp=$1 WHERE slug='jahit-rina' RETURNING id",[number]);
  const base = await serve(t,pool,{dispatch:settings});
  const admin = browserClient(base);
  await admin.request('/api/v1/session');
  await admin.request('/api/v1/session',{body:{email:seedEmails.operator,password}});
  const permissionPath = '/api/v1/management/partners/'+business.id+'/whatsapp-permission';
  await sync();
  assert.equal(writes.length,0);
  await admin.request(permissionPath,{body:{action:'grant',version:0,evidence:'Izin mitra uji',confirmed:'yes'}});
  await sync();
  assert.deepEqual(resources.get(keyPath).allowedChats,[group,alias,chat].sort());
  for (const path of [receiptPath,inboundPath]) {
    assert.deepEqual(resources.get(path).filters.conditions[0].value,[group,alias,chat,number+'@s.whatsapp.net'].sort());
  }
  assert.deepEqual(resources.get(inboundPath).filters.conditions[1],typeFilter);
  const permission = (await pool.query('SELECT sender_alias,version FROM whatsapp_dispatch_permissions WHERE business_id=$1',[business.id])).rows[0];
  assert.deepEqual(permission,{sender_alias:alias,version:1});
  await sync();
  assert.equal(writes.length,3);
  await admin.request(permissionPath,{body:{action:'revoke',version:1,evidence:'Izin uji dicabut'}});
  await sync();
  assert.deepEqual(resources.get(keyPath).allowedChats,[group]);
  assert.deepEqual(resources.get(inboundPath).filters.conditions[0].value,[group]);
});

test('partner demo isolates participants and delivers a single invitation from the admin dashboard', async t => {
  const { pool } = await isolatedDatabase(t);
  await migrate(pool);
  const password = token();
  await seed(pool,password);
  const base = await serve(t,pool);
  const admin = browserClient(base);
  const participant = browserClient(base);
  const second = browserClient(base);
  const solo = browserClient(base);
  const path = '/pengelola/mitra/kontak-uji';
  for (const client of [admin,participant,second,solo]) await client.request('/api/v1/session');

  await admin.request('/api/v1/session',{body:{email:seedEmails.operator,password}});
  await participant.request(path,{body:{name:'Penjahit Demo'},status:401});
  const contact = await admin.request(path,{body:{name:'Penjahit Uji'},status:201});
  assert.deepEqual(await admin.request(path,{body:{name:' penjahit uji '}}),{id:contact.id,existing:true});
  const detail = `${path}/${contact.id}`;
  assert.match(await admin.request(detail,{raw:true}), /Pratinjau undangan/);
  const { url } = await admin.request(detail+'/tautan',{body:{}});
  const pairing = new URL(url);
  assert.equal(pairing.origin,base);
  assert.equal(pairing.pathname,'/mitra/demo/tautkan');
  assert.match(await participant.request(pairing.pathname,{raw:true}), /Kode peserta/);
  const code = pairing.hash.slice(1);
  const old = await admin.request(detail+'/tautan',{body:{}});
  await participant.request(pairing.pathname,{body:{code},status:409});
  const currentCode = new URL(old.url).hash.slice(1);
  await participant.request(pairing.pathname,{body:{code:currentCode}});
  await second.request(pairing.pathname,{body:{code:currentCode},status:409});
  await participant.request('/mitra/demo/terima',{body:{},status:409});
  await Promise.all([admin.request(detail+'/kirim',{body:{}}),admin.request(detail+'/kirim',{body:{}})]);
  assert.deepEqual((await Promise.all([deliverDemoInvitation(pool),deliverDemoInvitation(pool)])).sort(),[false,true]);
  assert.match(await participant.request('/mitra/demo',{raw:true}), /Diterima simulator/);
  assert.doesNotMatch(await second.request('/mitra/demo',{raw:true}), /Penjahit Uji/);
  await participant.request('/mitra/demo/terima',{body:{}});
  await participant.request('/mitra/demo/terima',{body:{}});
  assert.match(await admin.request(detail,{raw:true}), /Bergabung dalam simulasi/);
  await admin.request(detail+'/batalkan',{body:{},status:409});
  await solo.request('/mitra/demo/mulai',{body:{},status:201});
  assert.equal(await deliverDemoInvitation(pool),true);
  assert.doesNotMatch(await solo.request('/mitra/demo',{raw:true}), /Penjahit Uji/);
  await solo.request('/mitra/demo/terima',{body:{}});
  await solo.request('/mitra/demo/keluar',{body:{}});
  assert.match(await solo.request('/mitra/demo',{raw:true}), /Mulai simulasi/);
  assert.equal((await solo.request('/api/v1/session')).user,null);

  const expired = await admin.request(path,{body:{name:'Kontak Kadaluarsa'},status:201});
  const expiredLink = await admin.request(`${path}/${expired.id}/tautan`,{body:{}});
  await pool.query(`UPDATE partner_demo_contacts SET pairing_expires_at=now()-interval '1 second' WHERE id=$1`,[expired.id]);
  await second.request(pairing.pathname,{body:{code:new URL(expiredLink.url).hash.slice(1)},status:409});
  await admin.request(`${path}/${expired.id}/batalkan`,{body:{}});
  await admin.request(`${path}/${expired.id}/kirim`,{body:{},status:409});
});

test('a partner profile opens its own repeatable demo invitation without copying the partner phone', async t => {
  const { pool } = await isolatedDatabase(t);
  await migrate(pool);
  const password = token();
  await seed(pool,password);
  const reviewName = 'Jahit Draf Uji 016';
  const { rows:[draft] } = await pool.query(`INSERT INTO businesses (name,slug,area,description)
    VALUES ($1,'jahit-draf-uji-016','Semarang','Profil sintetis untuk undangan.') RETURNING id`,[reviewName]);
  const { rows:[published] } = await pool.query(`UPDATE businesses SET whatsapp='6281200000160'
    WHERE slug='jahit-rina' RETURNING id,whatsapp`);
  const base = await serve(t,pool);
  const admin = browserClient(base);
  const participant = browserClient(base);
  for (const client of [admin,participant]) await client.request('/api/v1/session');
  await admin.request('/api/v1/session',{body:{email:seedEmails.operator,password}});
  const demoPath = '/pengelola/mitra/kontak-uji';
  const draftAction = demoPath+'/profil/'+draft.id;
  const publishedAction = demoPath+'/profil/'+published.id;
  assert.ok((await admin.request('/pengelola/mitra/'+draft.id,{raw:true})).includes(draftAction));
  assert.ok((await admin.request('/pengelola/mitra/'+published.id,{raw:true})).includes(publishedAction));
  await participant.request(publishedAction,{body:{},status:401});
  await admin.request(demoPath+'/profil/'+randomUUID(),{body:{},status:404});
  const manual = await admin.request(demoPath,{body:{name:'Penjahit uji'},status:201});
  const first = await admin.request(publishedAction,{body:{},status:201});
  const second = await admin.request(draftAction,{body:{},status:201});
  assert.equal(new Set([manual.id,first.id,second.id]).size,3);
  assert.deepEqual(await admin.request(publishedAction,{body:{}}),{id:first.id,existing:true});
  const detail = demoPath+'/'+first.id;
  const invite = await admin.request(detail,{raw:true});
  assert.ok(invite.includes('Penjahit uji') && !invite.includes(published.whatsapp));
  assert.match(await admin.request(demoPath+'/'+second.id,{raw:true}),new RegExp(reviewName));
  await admin.request(detail+'/kirim',{body:{}});
  assert.equal(await deliverDemoInvitation(pool),true);
  const code = new URL((await admin.request(detail+'/tautan',{body:{}})).url).hash.slice(1);
  await participant.request('/mitra/demo/tautkan',{body:{code}});
  const inbox = await participant.request('/mitra/demo',{raw:true});
  assert.ok(inbox.includes('Penjahit uji') && !inbox.includes('Jahit Rina') && !inbox.includes(published.whatsapp));
  await participant.request('/mitra/demo/terima',{body:{}});
  assert.notEqual((await admin.request(publishedAction,{body:{},status:201})).id,first.id);
});

test('the configured WhatsApp group link is visible on the admin partner profile only', async t => {
  const { pool } = await isolatedDatabase(t);
  await migrate(pool);
  const password = token();
  await seed(pool,password);
  const { rows:[partner] } = await pool.query("SELECT id FROM businesses WHERE slug='jahit-rina'");
  const link = 'https://chat.whatsapp.com/merajut-fixture-test';
  const testGroup = testGroupInvitation({PARTNER_TEST_GROUP_LINK:link,PARTNER_TEST_GROUP_LABEL:'Test'});
  for (const unsafe of ['https://chat.whatsapp.com.example.test/merajut-fixture-test', 'https://chat.whatsapp.com/merajut-fixture-test?next=unsafe']) {
    assert.throws(() => testGroupInvitation({PARTNER_TEST_GROUP_LINK:unsafe}),/valid WhatsApp group invitation link/);
  }
  const base = await serve(t,pool,{testGroup,demo:true});
  const guest = browserClient(base);
  const tailor = browserClient(base);
  const admin = browserClient(base);
  for (const client of [admin,tailor,guest]) await client.request('/api/v1/session');
  await tailor.request('/api/v1/session',{body:{email:seedEmails.provider,password}});
  await admin.request('/api/v1/session',{body:{email:seedEmails.operator,password}});
  const profile = '/pengelola/mitra/'+partner.id;
  for (const publicPath of ['/','/penjahit/jahit-rina','/mitra/demo']) {
    assert.ok(!(await guest.request(publicPath,{raw:true})).includes(link));
  }
  assert.ok(!(await guest.request(profile,{raw:true,status:302})).includes(link));
  assert.ok(!(await tailor.request(profile,{raw:true,status:403})).includes(link));
  const html = await admin.request(profile,{raw:true});
  assert.ok(html.includes(`href="${link}" target="_blank" rel="noreferrer">Gabung di WhatsApp`));
  assert.match(html,/Salin tautan undangan/);
  assert.doesNotMatch(html,/Simulasi undangan grup uji/);
  assert.ok(!(await admin.request('/pengelola/mitra/baru',{raw:true})).includes(link));
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM partner_demo_contacts')).rows[0].count,0);
});

test('pilot invitations require WhatsApp proof, the original session, and current admin approval', async t => {
  const { pool } = await isolatedDatabase(t);
  await migrate(pool);
  const password = token();
  await seed(pool,password);
  const webhookSecret = token();
  const group = 'https://chat.whatsapp.com/merajut-test-fixture';
  const sessionId = randomUUID();
  const lookupKey = token();
  const alias = '412345678901000@lid';
  const lookup = createServer((req,res) => {
    if (req.url !== `/api/sessions/${sessionId}/contacts/${encodeURIComponent(alias)}/phone` || req.headers['x-api-key'] !== lookupKey) {
      res.writeHead(403).end();
      return;
    }
    res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({contactId:alias,phone:'6281200000104'}));
  });
  lookup.listen(0,'127.0.0.1');
  await once(lookup,'listening');
  t.after(() => new Promise(resolve => lookup.close(resolve)));
  const pilot = partnerPilotSettings({ PARTNER_PILOT_ENABLED:'1', PILOT_WHATSAPP_NUMBER:'6280000000101',
    PILOT_WHATSAPP_GROUP_LINK:group, PILOT_OPENWA_SESSION_ID:sessionId, PILOT_OPENWA_WEBHOOK_SECRET:webhookSecret,
    PILOT_OPENWA_LOOKUP_URL:'http://127.0.0.1:' + lookup.address().port, PILOT_OPENWA_LOOKUP_KEY:lookupKey },dispatchSettings());
  const base = await serve(t,pool,{pilot});
  const owner = browserClient(base);
  const otherSession = browserClient(base);
  const outsider = browserClient(base);
  const admin = browserClient(base);
  const path = '/mitra/pilot';
  const reviewPath = '/pengelola/mitra/pilot';
  for (const client of [admin,owner,otherSession,outsider]) await client.request('/api/v1/session');
  await owner.request('/api/v1/session',{body:{email:seedEmails.provider,password}});
  await otherSession.request('/api/v1/session',{body:{email:seedEmails.provider,password}});
  await outsider.request('/api/v1/session',{body:{email:seedEmails.otherCustomer,password}});
  await admin.request('/api/v1/session',{body:{email:seedEmails.operator,password}});
  await owner.request(reviewPath,{body:{},status:403});
  const details = {name:'Mitra Pilot',phone:'0812 0000 0102',consent:'yes'};
  await owner.request(path,{body:{...details,consent:'no'},status:422});
  const { code } = await owner.request(path,{body:details,status:201});
  const enrollment = await pool.query(`SELECT id,revision,phone FROM partner_pilot_enrollments WHERE pilot_id=$1`,[pilot.sessionId]).then(result=>result.rows[0]);
  assert.equal(enrollment.phone,'6281200000102');
  const review = reviewPath+'/'+enrollment.id;
  await admin.request(review,{body:{action:'approve',revision:enrollment.revision},status:409});
  await owner.request(path+'/undangan',{raw:true,status:404});

  const deliver = async (chatId, signatureSecret = webhookSecret, session = pilot.sessionId, proofCode = code) => {
    const payload = JSON.stringify({event:'message.received',sessionId:session,idempotencyKey:randomUUID(),timestamp:new Date().toISOString(),
      data:{chatId,from:chatId,fromMe:false,type:'text',body:'MERAJUT PILOT '+proofCode,timestamp:Math.floor(Date.now()/1000)}});
    return fetch(base+'/webhooks/openwa-pilot',{method:'POST',body:payload,headers:{'content-type':'application/json',
      'x-openwa-signature':'sha256='+createHmac('sha256',signatureSecret).update(payload).digest('hex')}});
  };
  const chatId = enrollment.phone+'@s.whatsapp.net';
  assert.equal((await deliver(chatId,token())).status,401);
  assert.equal((await deliver(chatId,webhookSecret,randomUUID())).status,204);
  assert.equal((await deliver('6281200000103@c.us')).status,204);
  assert.equal((await deliver(alias)).status,204);
  await owner.request(path+'/konfirmasi',{body:{},status:409});
  assert.equal((await deliver(chatId)).status,204);
  assert.equal((await deliver(chatId)).status,204);
  await otherSession.request(path+'/konfirmasi',{body:{},status:409});
  await owner.request(path+'/konfirmasi',{body:{}});
  await admin.request(review,{body:{action:'approve',revision:enrollment.revision},status:409});
  await admin.request(review,{body:{action:'approve',revision:2,businessId:randomUUID()},status:409});
  await admin.request(review,{body:{action:'approve',revision:2}});
  const page = await owner.request(path,{raw:true});
  assert.match(page,/Buka undangan grup uji/);
  assert.doesNotMatch(page,/chat\.whatsapp\.com/);
  assert.ok((await owner.request(path+'/undangan',{raw:true,status:302})).includes(group));
  await outsider.request(path+'/undangan',{raw:true,status:404});
  await admin.request(review,{body:{action:'joined',revision:3}});
  assert.match(await owner.request(path,{raw:true}), /Bergabung/);
  const changed = await owner.request(path,{body:{...details,phone:'0812 0000 0104'},status:201});
  await owner.request(path+'/undangan',{raw:true,status:404});
  assert.equal((await deliver(alias,webhookSecret,pilot.sessionId,changed.code)).status,204);
  await owner.request(path+'/konfirmasi',{body:{}});
  await owner.request(path+'/cabut',{body:{}});
  const state = await pool.query('SELECT code_digest,withdrawn_at,approved_at,joined_at FROM partner_pilot_enrollments WHERE id=$1',[enrollment.id]).then(result=>result.rows[0]);
  assert.ok(state.withdrawn_at);
  assert.equal(state.code_digest,state.approved_at);
  assert.equal(state.approved_at,state.joined_at);
  assert.equal(state.joined_at,null);
  assert.match(await admin.request(reviewPath,{raw:true}), /Belum ada pendaftaran/);
});

test('Merajut name upgrade preserves fixture identity, proof links and active sessions', async t => {
  const {pool} = await isolatedDatabase(t);
  await migrate(pool);
  const password = randomBytes(20).toString('hex');
  await seed(pool,password);
  const previous = 'customer@marajut.test';
  const {rows:[customer]} = await pool.query(`UPDATE users SET email=$1 WHERE email=$2
    RETURNING id,password_digest`,[previous,seedEmails.customer]);
  const code = token();
  const {rows:[proof]} = await pool.query(`INSERT INTO account_challenges(purpose,email,user_id,code_digest,expires_at)
    VALUES('recovery',$1,$2,$3,now()+interval '10 minutes') RETURNING id`,[previous,customer.id,digest(code)]);
  const session = await startSession(pool,customer.id);
  const {rows:[occupied]} = await pool.query(`INSERT INTO users(email,display_name,password_digest,role,verified_at)
    VALUES('occupied@marajut.test','Satu',$1,'customer',now()),('occupied@merajut.test','Dua',$1,'customer',now())
    RETURNING id,email`,[customer.password_digest]);

  await pool.query("DELETE FROM schema_migrations WHERE name='013_merajut_brand.sql'");
  await migrate(pool);
  await migrate(pool);
  assert.deepEqual((await pool.query('SELECT id,password_digest FROM users WHERE email=$1',[seedEmails.customer])).rows[0],customer);
  assert.equal((await pool.query('SELECT email FROM account_challenges WHERE id=$1',[proof.id])).rows[0].email,seedEmails.customer);
  assert.equal((await pool.query('SELECT email FROM users WHERE id=$1',[occupied.id])).rows[0].email,occupied.email);

  const base = await serve(t,pool);
  const client = browserClient(base);
  await client.request('/api/v1/session');
  assert.equal((await client.request('/akun/periksa',{body:{code}})).existing,true);
  await client.request('/api/v1/session',{body:{email:previous,password}});
  assert.equal((await client.request('/api/v1/session')).user.id,customer.id);
  await client.request('/api/v1/session',{body:{email:occupied.email,password}});
  assert.equal((await client.request('/api/v1/session')).user.id,occupied.id);

  const csrf = token();
  const legacyHeaders = {cookie:`marajut_session=${session}; marajut_csrf=${csrf}`};
  assert.equal((await fetch(base+'/api/v1/session',{headers:legacyHeaders}).then(res=>res.json())).user.id,customer.id);
  const signedOut = await fetch(base+'/api/v1/session/logout',{method:'POST',headers:{...legacyHeaders,
    origin:base,'x-csrf-token':csrf,'content-type':'application/json'},body:'{}'});
  assert.equal(signedOut.status,200);
  assert.equal((await fetch(base+'/api/v1/session',{headers:legacyHeaders}).then(res=>res.json())).user,null);
});

test('Express and PostgreSQL workflow', async t => {
  const {pool,schema}=await isolatedDatabase(t);
  const fixtureSecret = randomBytes(24).toString('hex');
  process.env.SIMULATION_WEBHOOK_SECRET = fixtureSecret;
  const base=await serve(t,pool);
  const client = browserClient(base);
  const customer = browserClient(base);
  const foreignCustomer = browserClient(base);
  const tailor = browserClient(base);
  const foreignTailor = browserClient(base);
  const password = randomBytes(18).toString('hex');

  await t.test('fresh migration, rerun, seeded catalog and protected cookie sign-in', async () => {
    await client.request('/health/ready', { status: 503 });
    await migrate(pool);
    await migrate(pool);
    // Exercise the compatibility paths for inquiries already in flight at migration time.
    // The managed workflow suite uses the production OPEN default in a separate schema.
    await pool.query('ALTER TABLE inquiries ALTER COLUMN dispatch_state DROP DEFAULT');
    await seed(pool, password);
    await seed(pool, password);
    await client.request('/health/ready');
    const page = await client.request('/', { raw: true });
    assert.match(page, /Layanan jahit di sekitar Anda/);
    assert.equal((await client.request('/api/v1/services')).length, 3);
    await customer.request('/api/v1/inquiries', { status: 401 });
    await customer.request('/api/v1/session', {
      body: { email: seedEmails.customer, password }, headers: { origin: 'https://other.invalid' }, status: 403
    });
    await customer.request('/api/v1/session', { body: { email: seedEmails.customer, password: 'wrong' }, status: 401 });
    for (const [session, email] of [[customer, seedEmails.customer], [foreignCustomer, seedEmails.otherCustomer],
      [tailor, seedEmails.provider], [foreignTailor, seedEmails.otherProvider]]) {
      await session.request('/api/v1/session');
      await session.request('/api/v1/session', { body: { email, password } });
    }
    await customer.request('/api/v1/messages/preference', { body: { enabled: true } });
  });

  await t.test('Merajut offers a local chat destination only when intake is enabled', async () => {
    const home = await client.request('/', { raw: true });
    assert.match(home, /Merajut/);
    assert.match(home, /Buka simulasi WhatsApp/);
    const chatLogin = await client.request('/login?next=%2Fworkspace%2Fintake', { raw:true });
    assert.match(chatLogin, /name="next" value="\/workspace\/intake"/);
    const external = await client.request('/login?next=https%3A%2F%2Fexample.invalid', { raw:true });
    assert.doesNotMatch(external, /name="next"/);

    const webOnly = createServer(createApp(pool, { mode:'disabled' }));
    webOnly.listen(0, '127.0.0.1');
    await once(webOnly, 'listening');
    try {
      const guest = browserClient('http://127.0.0.1:' + webOnly.address().port);
      const page = await guest.request('/', { raw:true });
      assert.match(page, /Minta penawaran/);
      assert.doesNotMatch(page, /href="\/workspace\/intake"/);
      assert.doesNotMatch(await guest.request('/login?next=%2Fworkspace%2Fintake', { raw:true }), /name="next"/);
      await guest.request('/workspace/intake', { raw:true, status:404 });
    } finally {
      await new Promise(resolve => webOnly.close(resolve));
    }
  });

  let serviceId;
  let requestId;
  const createRequest = () => ({
    serviceId, description: 'Shorten two pairs of trousers by three centimeters.', key: randomUUID()
  });
  const details = (session, id, status) => session.request('/api/v1/inquiries/' + id, { status });
  const newQuote = (session, id, amount, revision, status = 201) =>
    session.request('/api/v1/provider/inquiries/' + id + '/quotes', {
      body: { amount, eta: '2099-12-04', terms: 'Adjust hems and collect in store.', validHours: 48, revision }, status
    });

  await t.test('catalog management and repeat-safe inquiry stay within owner scope', async () => {
    const { services } = await tailor.request('/api/v1/provider/services');
    assert.equal(services.length, 2);
    const body = { name: 'Sleeve repair', description: 'Repair a loose sleeve seam.', price: 20000, active: true };
    await foreignTailor.request('/api/v1/provider/services/' + services[0].id, { body, status: 404 });
    await customer.request('/api/v1/provider/services', { body, status: 403 });
    const service = await tailor.request('/api/v1/provider/services', { body, status: 201 });
    serviceId = service.id;
    await tailor.request('/api/v1/provider/services/' + serviceId, { body: { ...body, price: 22000 } });
    const inquiry = createRequest();
    const result = await customer.request('/api/v1/inquiries', { body: inquiry, status: 201 });
    requestId = result.id;
    assert.equal((await customer.request('/api/v1/inquiries', { body: inquiry })).id, requestId);
    await customer.request('/api/v1/inquiries', { body: { ...inquiry, description: 'Changed request.' }, status: 409 });
    assert.equal((await tailor.request('/api/v1/inquiries')).length, 1);
    assert.equal((await foreignTailor.request('/api/v1/inquiries')).length, 0);
    assert.equal((await foreignCustomer.request('/api/v1/inquiries')).length, 0);
    await details(foreignTailor, requestId, 404);
    await details(foreignCustomer, requestId, 404);
    await newQuote(foreignTailor, requestId, 25000, 1, 404);
    assert.equal((await details(tailor, requestId)).events.length, 1);
  });

  let orderId;
  await t.test('explicit acceptance rejects stale, incorrect and expired quote versions', async () => {
    const first = await newQuote(tailor, requestId, 25000, 1);
    const second = await newQuote(tailor, requestId, 27000, 2);
    assert.equal(second.version, 2);
    const decide = (session, quote, version, status) => session.request('/api/v1/quotes/' + quote.id + '/decisions',
      { body: { version, decision: 'ACCEPTED' }, status });
    await decide(customer, first, 1, 409);
    await decide(customer, second, 1, 409);
    await decide(foreignCustomer, second, 2, 404);
    const accepted = await Promise.all([decide(customer, second, 2, 200), decide(customer, second, 2, 200)]);
    orderId = accepted[0].orderId;
    assert.ok(orderId);
    assert.equal(accepted[1].orderId, orderId);
    assert.deepEqual(accepted.map(row => row.replay).sort(), [false, true]);
    const privateDetail = await details(customer, requestId);
    assert.deepEqual(privateDetail.quotes.map(row => row.status), ['ACCEPTED', 'SUPERSEDED']);
    assert.equal(privateDetail.order.amount, 27000);
    assert.equal(privateDetail.events.filter(row => row.kind === 'ORDER_CONFIRMED').length, 1);

    const other = await customer.request('/api/v1/inquiries', { body: createRequest(), status: 201 });
    const expired = await newQuote(tailor, other.id, 35000, 1);
    await pool.query("UPDATE quotes SET expires_at = now() - interval '1 second' WHERE id = $1", [expired.id]);
    const listedQuote = async () => (await customer.request('/api/v1/inquiries')).find(item => item.id === other.id);
    assert.equal((await listedQuote()).quote_expired, true);
    await decide(customer, expired, 1, 409);
    const reissued = await newQuote(tailor, other.id, 37000, 2);
    assert.equal(reissued.version, 2);
    assert.equal((await listedQuote()).quote_expired, false);
    assert.ok(!(await details(customer, other.id)).order);
  });

  await t.test('legal order transitions and event history persist across pools', async () => {
    const path = '/api/v1/provider/orders/' + orderId + '/transitions';
    await customer.request('/api/v1/orders/' + orderId + '/review', { body: { rating: 5 }, status: 409 });
    await tailor.request(path, { body: { action: 'complete', revision: 1 }, status: 409 });
    await foreignTailor.request(path, { body: { action: 'start', revision: 1 }, status: 404 });
    await tailor.request(path, { body: { action: 'start', revision: 1 } });
    await tailor.request(path, { body: { action: 'ready', revision: 1 }, status: 409 });
    await tailor.request(path, { body: { action: 'ready', revision: 2 } });
    await tailor.request(path, { body: { action: 'complete', revision: 3 } });
    const freshReader = new pg.Pool({ options: '-c search_path=' + schema });
    try {
      assert.equal((await freshReader.query('SELECT status FROM orders WHERE id = $1', [orderId])).rows[0].status,
        'COMPLETED');
    } finally {
      await freshReader.end();
    }
    const completed = await details(customer, requestId);
    assert.equal(completed.order.status, 'COMPLETED');
    assert.deepEqual(completed.events.filter(row => row.kind === 'ORDER_UPDATED').map(row => row.new_status),
      ['IN_PROGRESS', 'READY', 'COMPLETED']);
    const page = await customer.request('/requests/' + requestId, { raw: true });
    assert.match(page, /Detail pesanan/);
    assert.match(page, /Versi sebelumnya/);
    assert.doesNotMatch(page, /payment successful/i);
  });

  await t.test('completed service feedback is private, unique and tied to the assigned tailor', async () => {
    const review = '/api/v1/orders/' + orderId + '/review';
    const reply = '/api/v1/provider/orders/' + orderId + '/review/reply';
    const url = '/requests/' + requestId;
    const body = { rating: 5, comment: 'Rapi & nyaman <uji>' };
    await foreignCustomer.request(review, { body, status: 404 });
    await customer.request(review, { body: { rating: 6 }, status: 422 });
    await customer.request(review, { body, status: 201 });
    await customer.request(review, { body, status: 409 });
    await foreignTailor.request(reply, { body: { reply: 'Bukan pesanan saya.' }, status: 404 });
    assert.doesNotMatch(await foreignTailor.request('/workspace/ulasan', { raw: true }), /Rapi/);
    assert.match(await tailor.request('/workspace/ulasan', { raw: true }), /Rapi &amp; nyaman &lt;uji&gt;/);
    await tailor.request(reply, { body: { reply: 'Terima kasih atas masukannya.' } });
    await tailor.request(reply, { body: { reply: 'Tanggapan duplikat' }, status: 409 });
    assert.match(await customer.request(url, { raw: true }), /Terima kasih atas masukannya/);
    assert.match(await customer.request('/akun/notifikasi', { raw: true }), /Mitra menanggapi ulasan Anda/);
    assert.doesNotMatch(await client.request('/penjahit/jahit-rina', { raw: true }), /Rapi &amp; nyaman/);
  });

  await t.test('a business photo is normalized and accessible only through authorized profiles', async () => {
    const manager = browserClient(base);
    await manager.request('/api/v1/session');
    await manager.request('/api/v1/session', { body: { email: seedEmails.operator, password } });
    const { rows: [business] } = await pool.query("SELECT id FROM businesses WHERE slug='jahit-rina'");
    const managed = '/api/v1/management/partners/' + business.id + '/photo';
    const own = '/api/v1/provider/profile/photo';
    const published = '/penjahit/jahit-rina/foto';
    const photo = await sharp({ create: { width: 10, height: 14, channels: 3, background: '#512746' } })
      .png().toBuffer();
    const upload = (body, status) => ({ body, status, headers: { 'content-type': 'image/png' }, raw: true });
    await pool.query('UPDATE businesses SET published=false WHERE id=$1', [business.id]);
    try {
      await customer.request(managed, { status: 403 });
      await manager.request(managed, upload(photo, 204));
      await client.request(published, { raw: true, status: 404 });
      await foreignTailor.request(own, { status: 404 });
      const privateCopy = await tailor.request(own, { raw: 'bytes' });
      assert.equal((await sharp(privateCopy).metadata()).format, 'jpeg');
      await tailor.request(own, upload(Buffer.from('invalid photo'), 422));
      await pool.query('UPDATE businesses SET published=true WHERE id=$1', [business.id]);
      assert.deepEqual(await client.request(published, { raw: 'bytes' }), privateCopy);
      assert.match(await client.request('/penjahit/jahit-rina', { raw: true }), /Foto usaha Jahit Rina/);
      await tailor.request(own + '/remove', { body: {} });
      await client.request(published, { raw: true, status: 404 });
    } finally {
      await pool.query('UPDATE businesses SET published=true WHERE id=$1', [business.id]);
    }
  });

  await t.test('duplicate intents, retry, failure, and lost responses preserve the order', async () => {
    const { rows: [original] } = await pool.query(`SELECT * FROM notification_outbox
      WHERE purpose = 'ORDER_READY'`);
    await enqueue(pool, original.event_id, original.recipient_id, original.purpose, 'simulated');
    const count = async () => Number((await pool.query('SELECT count(*) FROM notification_outbox')).rows[0].count);
    assert.equal(await count(), 5);
    while (await processNext(pool, simulator(pool, 'first'), () => 0)) {}
    const { rows } = await pool.query('SELECT state, attempts FROM notification_outbox');
    assert.ok(rows.every(row => row.state === 'SIMULATED' && row.attempts === 2));
    await pool.query(`UPDATE notification_outbox SET state = 'SENDING', lease_until = now() - interval '1 second'
      WHERE id = $1`, [original.id]);
    await Promise.all([processNext(pool, simulator(pool)), processNext(pool, simulator(pool))]);
    assert.equal(Number((await pool.query('SELECT count(*) FROM simulated_messages')).rows[0].count), 5);

    const next = await customer.request('/api/v1/inquiries', { body: createRequest(), status: 201 });
    await newQuote(tailor, next.id, 45000, 1);
    while (await processNext(pool, simulator(pool, 'transient'), () => 0)) {}
    const failed = (await customer.request('/api/v1/messages')).messages.find(row => row.inquiry_id === next.id);
    assert.equal(failed.state, 'FAILED');
    assert.equal((await details(customer, requestId)).order.status, 'COMPLETED');
    assert.equal(await count(), 6);

    await customer.request('/api/v1/messages/preference', { body: { enabled: false } });
    const disabled = await customer.request('/api/v1/inquiries', { body: createRequest(), status: 201 });
    await newQuote(tailor, disabled.id, 46000, 1);
    await processNext(pool, simulator(pool));
    const suppressed = (await customer.request('/api/v1/messages')).messages.find(row => row.inquiry_id === disabled.id);
    assert.equal(suppressed.state, 'SUPPRESSED');
    assert.equal((await foreignCustomer.request('/api/v1/messages')).messages.length, 0);
    await customer.request('/api/v1/session/logout', { body: {} });
    await customer.request('/api/v1/inquiries', { status: 401 });
  });

  const operator = browserClient(base);
  const secondSession = browserClient(base);
  const login = async (agent, email) => {
    await agent.request('/api/v1/session');
    await agent.request('/api/v1/session', { body: { email, password } });
  };
  const inbound = (agent, body, status = 202) => agent.request('/api/v1/intake/events', {
    body: { eventId: randomUUID(), ...body }, status
  });
  const state = agent => agent.request('/api/v1/intake');
  const action = (agent, threadId, kind, payload = {}, status = 200) =>
    agent.request('/api/v1/intake/threads/' + threadId + '/actions', { body: { kind, ...payload }, status });
  const start = (agent, senderId, status = 201) =>
    agent.request('/api/v1/intake/binding/start', { body: { senderId }, status });
  const confirm = (agent, challengeId, status = 200) =>
    agent.request('/api/v1/intake/binding/confirm', { body: { challengeId }, status });
  const drain = async () => { while (await processInbound(pool)) {} };
  const webhook = async (value, status, signed = true) => {
    const body = JSON.stringify(value);
    const signature = signed ? createHmac('sha256', fixtureSecret).update(body).digest('hex') : '0'.repeat(64);
    const response = await fetch(base + '/simulated/webhooks/whatsapp', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-simulation-signature': signature }, body
    });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  };

  await t.test('signed ingress normalizes, deduplicates and retries without partial writes', async () => {
    const envelope = { eventId: 'fixture-1', sender: 'fixture:unassigned', kind: 'text', text: '  Need help  ' };
    assert.equal(normalizeSimulation(envelope).payload.text, 'Need help');
    await webhook(envelope, 401, false);
    await webhook({ ...envelope, kind: 'unsupported' }, 422);
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM inbound_inbox')).rows[0].count, 0);
    const first = await webhook(envelope, 202);
    assert.deepEqual(await webhook(envelope, 202), { id: first.id, duplicate: true });
    await webhook({ ...envelope, text: 'Different payload' }, 409);
    await processInbound(pool, {
      delaySeconds: () => 0,
      async apply(db, job) {
        await db.query('INSERT INTO inbound_threads (sender_id) VALUES ($1)', [job.sender_id]);
        throw new Error('Temporary fixture failure');
      }
    });
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM inbound_threads')).rows[0].count, 0);
    assert.equal((await pool.query('SELECT state FROM inbound_inbox WHERE id = $1', [first.id])).rows[0].state, 'RETRY_WAIT');
    await Promise.all([processInbound(pool), processInbound(pool)]);
    const row = (await pool.query('SELECT state, attempts FROM inbound_inbox WHERE id = $1', [first.id])).rows[0];
    assert.deepEqual(row, { state: 'PROCESSED', attempts: 2 });
    const messages = (await pool.query('SELECT body FROM inbound_messages WHERE inbox_id = $1', [first.id])).rows;
    assert.deepEqual(messages, [{ body: 'Need help' }]);
    await webhook({ ...envelope, eventId: 'fixture-2', kind: 'handoff', text: undefined }, 202);
    await drain();
    await login(operator, seedEmails.operator);
    const [unassigned] = (await state(operator)).threads;
    assert.equal(unassigned.state, 'AWAITING_HUMAN');
    assert.equal((await state(tailor)).threads.length, 0);
    await action(operator, unassigned.id, 'claim');
    await action(operator, unassigned.id, 'reply', { text: 'Choose a service so we can route this request.' });
    assert.equal((await operator.request('/api/v1/intake/threads/' + unassigned.id)).messages.at(-1).direction, 'OUTBOUND');
    await action(operator, unassigned.id, 'return');
    assert.equal((await state(operator)).threads.length, 0);
  });

  let convertedRequest;
  await t.test('sender proof and confirmation enforce identity, session, expiry and single use', async () => {
    await login(customer, seedEmails.customer);
    await login(secondSession, seedEmails.customer);
    await inbound(customer, { kind: 'text', text: 'I need to shorten jeans.' });
    await inbound(foreignCustomer, { kind: 'text', text: 'Separate customer conversation.' });
    await inbound(tailor, { kind: 'text', text: 'Not a customer.' }, 403);
    await drain();
    const { sender, threads: [thread] } = await state(customer);
    assert.equal(thread.state, 'AWAITING_CUSTOMER');
    await start(foreignCustomer, sender.id, 404);
    await inbound(customer, { kind: 'select_service', serviceId });
    await inbound(customer, { kind: 'details', text: 'Shorten both trouser legs by three centimetres.' });
    await drain();
    assert.equal((await state(customer)).threads[0].draft_at, null);
    await action(customer, thread.id, 'convert', {}, 404);
    const expired = await start(customer, sender.id);
    await pool.query("UPDATE inbound_binding_challenges SET expires_at = now() - interval '1 second' WHERE id = $1", [expired.id]);
    const expiredReceipt = await inbound(customer, { kind: 'binding_proof', code: expired.code });
    await drain();
    assert.equal((await pool.query('SELECT state FROM inbound_inbox WHERE id = $1', [expiredReceipt.id])).rows[0].state, 'REJECTED');
    await confirm(customer, expired.id, 409);
    const challenge = await start(customer, sender.id);
    await confirm(customer, challenge.id, 409);
    const mismatched = await inbound(foreignCustomer, { kind: 'binding_proof', code: challenge.code });
    await drain();
    assert.equal((await pool.query('SELECT state FROM inbound_inbox WHERE id = $1', [mismatched.id])).rows[0].state, 'REJECTED');
    const proof = { eventId: randomUUID(), kind: 'binding_proof', code: challenge.code };
    const receipt = await inbound(customer, proof);
    assert.deepEqual(await inbound(customer, proof), { id: receipt.id, duplicate: true });
    await drain();
    await confirm(foreignCustomer, challenge.id, 404);
    await confirm(secondSession, challenge.id, 404);
    await confirm(customer, challenge.id);
    await confirm(customer, challenge.id, 409);
    const row = (await pool.query('SELECT state, payload FROM inbound_inbox WHERE id = $1', [receipt.id])).rows[0];
    assert.deepEqual(row, { state: 'PROCESSED', payload: {} });
    assert.ok((await state(customer)).threads[0].draft_at);
    assert.equal((await state(tailor)).threads.length, 0);
  });

  await t.test('assigned handoff isolates providers and converts once into the web order workflow', async () => {
    const [thread] = (await state(customer)).threads;
    await inbound(customer, { kind: 'handoff' });
    await drain();
    assert.equal((await state(tailor)).threads[0].state, 'AWAITING_HUMAN');
    assert.equal((await state(foreignTailor)).threads.length, 0);
    assert.equal((await state(operator)).threads.length, 0);
    await foreignTailor.request('/api/v1/intake/threads/' + thread.id, { status: 404 });
    await action(foreignTailor, thread.id, 'claim', {}, 404);
    await action(customer, thread.id, 'claim', {}, 403);
    await action(tailor, thread.id, 'claim');
    await action(tailor, thread.id, 'reply', { text: 'I can work on this alteration.' });
    const conversation = await customer.request('/api/v1/intake/threads/' + thread.id);
    assert.ok(conversation.messages.some(message => message.body === 'I can work on this alteration.'));
    await action(tailor, thread.id, 'return');
    assert.equal((await state(tailor)).threads.length, 0);
    const [foreignService] = (await foreignTailor.request('/api/v1/provider/services')).services;
    const reassignment = await inbound(customer, { kind: 'select_service', serviceId: foreignService.id });
    await drain();
    assert.equal((await pool.query('SELECT state FROM inbound_inbox WHERE id = $1', [reassignment.id])).rows[0].state,
      'REJECTED');
    assert.equal((await state(customer)).threads[0].service_id, serviceId);
    await inbound(customer, { kind: 'handoff' });
    await drain();
    await action(tailor, thread.id, 'claim');
    await action(tailor, thread.id, 'link', { inquiryId: randomUUID() }, 404);
    const results = await Promise.all([action(tailor, thread.id, 'convert'), action(customer, thread.id, 'convert')]);
    convertedRequest = results[0].inquiryId;
    assert.equal(results[1].inquiryId, convertedRequest);
    const inquiry = await details(customer, convertedRequest);
    assert.match(inquiry.inquiry.description, /Shorten both trouser legs/);
    assert.equal(inquiry.events.length, 1);
    await action(tailor, thread.id, 'resolve');
    assert.equal((await state(customer)).threads.find(item => item.id === thread.id).state, 'RESOLVED');
    const quote = await newQuote(tailor, convertedRequest, 28000, 1);
    const decision = await customer.request('/api/v1/quotes/' + quote.id + '/decisions',
      { body: { version: quote.version, decision: 'ACCEPTED' } });
    assert.ok(decision.orderId);
  });

  await t.test('authorized staff can link a matching existing request', async () => {
    await inbound(customer, { kind: 'select_service', serviceId });
    await inbound(customer, { kind: 'details', text: 'Follow up on an existing web request.' });
    await inbound(customer, { kind: 'handoff' });
    await drain();
    const [newThread] = (await state(tailor)).threads;
    await action(tailor, newThread.id, 'claim');
    await action(tailor, newThread.id, 'link', { inquiryId: convertedRequest }, 409);
    const linked = await action(tailor, newThread.id, 'link', { inquiryId: requestId });
    assert.equal(linked.inquiryId, requestId);
    assert.equal((await details(customer, requestId)).order.status, 'COMPLETED');
  });

  await t.test('provider profile edits and service visibility are reflected in public discovery', async () => {
    const profile = { name: 'Jahit Rina Semarang', area: 'Semarang Tengah dan sekitarnya',
      description: 'Permak dan perbaikan pakaian harian. Ceritakan kebutuhan Anda saat meminta penawaran.' };
    const profilePath = '/api/v1/provider/profile';
    await customer.request(profilePath, { body: profile, status: 403 });
    const business = await tailor.request(profilePath, { body: { ...profile, published: false } });
    assert.equal(business.published, true);
    const publicPage = await client.request('/penjahit/jahit-rina', { raw: true });
    assert.match(publicPage, /Jahit Rina Semarang/);
    assert.match(publicPage, /Semarang Tengah dan sekitarnya/);
    assert.ok(!publicPage.includes(seedEmails.provider));
    const catalog = await client.request('/api/v1/services');
    assert.ok(catalog.some(row => row.business === profile.name && row.about === profile.description));
    const other = await client.request('/penjahit/ruang-jahit-dewi', { raw: true });
    assert.doesNotMatch(other, /Jahit Rina Semarang/);
    const listing = { name: 'Sleeve repair', description: 'Repair a loose sleeve seam.', price: 22000, active: false };
    await tailor.request('/api/v1/provider/services/' + serviceId, { body: listing });
    assert.doesNotMatch(await client.request('/penjahit/jahit-rina', { raw: true }), /Sleeve repair/);
    await customer.request('/api/v1/inquiries', { body: createRequest(), status: 404 });
    await tailor.request('/api/v1/provider/services/' + serviceId, { body: { ...listing, active: true } });
    assert.match(await client.request('/penjahit/jahit-rina', { raw: true }), /Sleeve repair/);
    await pool.query('UPDATE businesses SET published = false WHERE slug = $1', ['jahit-rina']);
    await client.request('/penjahit/jahit-rina', { raw: true, status: 404 });
    await pool.query('UPDATE businesses SET published = true WHERE slug = $1', ['jahit-rina']);
  });

  await t.test('workspace reflects live state, due-date order and authorized conversation context', async () => {
    const board = (agent, view, status) => agent.request('/api/v1/provider/workspace' + (view ? '?view=' + view : ''), { status });
    const initial = await board(tailor, 'work');
    assert.ok(initial.items.some(item => item.id === convertedRequest && item.source === 'whatsapp'));
    const context = (await details(tailor, convertedRequest)).conversation;
    assert.ok(context.messages.some(message => message.body === 'I can work on this alteration.'));
    await details(foreignTailor, convertedRequest, 404);
    await board(customer, null, 403);
    const otherBoard = await board(foreignTailor, 'history');
    assert.deepEqual(otherBoard.items, []);
    assert.deepEqual(otherBoard.counts, {});
    const requested = await customer.request('/api/v1/inquiries', { body: { ...createRequest(),
      desiredDate: '2099-12-03' }, status: 201 });
    let queue = await board(tailor, 'inbox');
    assert.equal(queue.counts.inbox, queue.items.length);
    const queueRow = queue.items.find(item => item.id === requested.id);
    assert.equal(queueRow.customer_name, 'Ayu');
    assert.equal(queueRow.brief, createRequest().description);
    const clarifyPath = '/api/v1/inquiries/' + requested.id + '/actions';
    await tailor.request(clarifyPath, { body: { action: 'clarify', revision: 1, detail: 'Confirm the length.' } });
    assert.ok((await board(tailor, 'clarify')).items.some(item => item.id === requested.id));
    await customer.request(clarifyPath, { body: { action: 'respond', revision: 2, detail: 'Final length 90 cm.' } });
    const quote = await newQuote(tailor, requested.id, 30000, 3);
    assert.ok((await board(tailor, 'quotes')).items.some(item => item.id === requested.id));
    const accepted = await customer.request('/api/v1/quotes/' + quote.id + '/decisions',
      { body: { version: quote.version, decision: 'ACCEPTED' } });
    queue = await board(tailor, 'work');
    assert.equal(queue.counts.work, queue.items.length);
    assert.ok(queue.items.every((item, index) => !index || queue.items[index - 1].due_date <= item.due_date));
    const progress = '/api/v1/provider/orders/' + accepted.orderId + '/transitions';
    await tailor.request(progress, { body: { action: 'start', revision: 1 } });
    await tailor.request(progress, { body: { action: 'ready', revision: 2 } });
    assert.ok((await board(tailor, 'ready')).items.some(item => item.id === requested.id));
    assert.ok(!(await board(tailor, 'work')).items.some(item => item.id === requested.id));
  });

  await t.test('service categories, intake details and itemized quote revisions stay consistent', async () => {
    const service = { name: 'Permak gaun', description: 'Permak gaun untuk acara.', price: 42000, active: true,
      category: 'alteration', leadDays: 4, intakeHint: 'Sebutkan panjang yang diinginkan.' };
    const selected = await tailor.request('/api/v1/provider/services', { body: service, status: 201 });
    const matching = await client.request('/api/v1/services?q=gaun&category=alteration');
    assert.equal(matching[0].id, selected.id);
    assert.equal(matching[0].lead_days, 4);
    assert.equal(matching[0].intake_hint, service.intakeHint);
    assert.deepEqual(await client.request('/api/v1/services?q=gaun&category=repair'), []);
    const request = { ...createRequest(), serviceId: selected.id, quantity: 2, fitNotes: 'Panjang 90 cm.' };
    const inquiry = await customer.request('/api/v1/inquiries', { body: request, status: 201 });
    await customer.request('/api/v1/inquiries', { body: { ...request, quantity: 3 }, status: 409 });
    const tailorDetail = await details(tailor, inquiry.id);
    assert.equal(tailorDetail.inquiry.quantity, 2);
    assert.equal(tailorDetail.inquiry.fit_notes, request.fitNotes);
    const items = [{ name: 'Permak utama', quantity: 2, unitPrice: 22000 },
      { name: 'Bahan tambahan', quantity: 1, unitPrice: 5000 }];
    const price = '/api/v1/provider/inquiries/' + inquiry.id + '/quotes';
    const draft = { items, eta: '2099-12-04', terms: 'Termasuk pengambilan di toko.', validHours: 24, revision: 1 };
    await tailor.request(price, { body: { ...draft, amount: 48000 }, status: 422 });
    const first = await tailor.request(price, { body: draft, status: 201 });
    assert.equal(first.amount, 49000);
    const revised = [{ name: 'Permak utama', quantity: 2, unitPrice: 23000 }, items[1]];
    const latest = await tailor.request(price, { body: { ...draft, items: revised, revision: 2 }, status: 201 });
    await customer.request('/api/v1/quotes/' + first.id + '/decisions', {
      body: { version: first.version, decision: 'ACCEPTED' }, status: 409
    });
    await customer.request('/api/v1/quotes/' + latest.id + '/decisions', {
      body: { version: latest.version, decision: 'ACCEPTED' }
    });
    const accepted = await details(customer, inquiry.id);
    assert.equal(accepted.order.amount, 51000);
    assert.deepEqual(accepted.order.line_items, revised);
    assert.deepEqual(accepted.quotes[1].line_items, items);
    await details(foreignTailor, inquiry.id, 404);
    await details(foreignCustomer, inquiry.id, 404);
  });

  await t.test('reference photos are normalized and limited to the request participants', async () => {
    const { id } = await customer.request('/api/v1/inquiries', { body: createRequest(), status: 201 });
    const path = '/api/v1/inquiries/' + id + '/photos';
    const png = await sharp({ create: { width: 20, height: 20, channels: 3, background: '#889965' } }).png().toBuffer();
    const upload = (actor, body, status = 201) => actor.request(path, {
      body, headers: { 'content-type': 'image/png' }, status
    });
    await upload(foreignCustomer, png, 404);
    await upload(tailor, png, 403);
    await upload(customer, Buffer.from('<html>not a photo</html>'), 422);
    await upload(customer, Buffer.alloc(3 * 1024 * 1024 + 1), 413);
    const photo = await upload(customer, png);
    const url = path + '/' + photo.id;
    const image = await tailor.request(url, { raw: 'bytes' });
    assert.equal((await sharp(image).metadata()).format, 'jpeg');
    await foreignTailor.request(url, { status: 404 });
    await foreignCustomer.request(url, { status: 404 });
    await client.request(url, { status: 401 });
    assert.deepEqual((await details(customer, id)).photos, [{ id: photo.id }]);
    await upload(customer, png);
    await upload(customer, png);
    await upload(customer, png, 409);
    await customer.request(url + '/remove', { body: {} });
    await tailor.request(url, { status: 404 });
    await newQuote(tailor, id, 22000, 1);
    await upload(customer, png, 409);
  });

  const getProof = async (email,purpose) => {
    let code;
    while (await processAccountMail(pool,async(job,value) => {
      if (job.email===email && job.purpose===purpose) code=value;
    })) {}
    assert.match(code,/^[0-9a-f]{64}$/);
    return code;
  };

  await t.test('a verified guest claims one request and its private photo; recovery revokes sessions',async() => {
    const guest=browserClient(base);
    const outsider=browserClient(base);
    const email='guest-pilot@merajut.test';
    await guest.request('/api/v1/session');
    await outsider.request('/api/v1/session');
    const draft={...createRequest(),email,quantity:2};
    const {draftId}=await guest.request('/akun/permintaan',{body:draft,status:202});
    assert.equal((await guest.request('/akun/permintaan',{body:draft,status:202})).draftId,draftId);
    const path='/akun/draf/'+draftId+'/photos';
    const image=await sharp({create:{width:12,height:12,channels:3,background:'#879b71'}}).png().toBuffer();
    await outsider.request(path,{body:image,headers:{'content-type':'image/png'},status:404});
    await guest.request(path,{body:image,headers:{'content-type':'image/png'},status:201});
    const code=await getProof(email,'guest');
    await outsider.request('/akun/periksa',{body:{code}});
    const claim=await guest.request('/akun/konfirmasi',{body:{code,name:'Pelanggan baru',password}});
    await outsider.request('/akun/konfirmasi',{body:{code,name:'Other',password},status:409});
    const request=await details(tailor,claim.inquiryId);
    assert.equal(request.inquiry.quantity,2);
    assert.equal(request.photos.length,1);
    await details(foreignTailor,claim.inquiryId,404);
    const recovery=await outsider.request('/akun/lupa',{body:{email},status:202});
    assert.deepEqual(await outsider.request('/akun/lupa',{body:{email:'absent@merajut.test'},status:202}),recovery);
    const reset=await getProof(email,'recovery');
    const replacement=password+'2';
    await outsider.request('/akun/konfirmasi',{body:{code:reset,password:replacement}});
    await details(guest,claim.inquiryId,401);
    await guest.request('/api/v1/session',{body:{email,password},status:401});
    await guest.request('/api/v1/session',{body:{email,password:replacement}});
    assert.equal((await details(guest,claim.inquiryId)).inquiry.quantity,2);
  });

  await t.test('manager invites, publishes and revokes one tailor with an audit trail',async() => {
    const newTailor=browserClient(base);
    const email='new-tailor@merajut.test';
    await customer.request('/api/v1/management',{status:403});
    const invite={name:'Jahit Uji',area:'Semarang Timur',description:'Permak pakaian untuk uji coba.',email,password};
    await operator.request('/api/v1/management/invites',{body:{...invite,password:'wrong'},status:403});
    const shop=await operator.request('/api/v1/management/invites',{body:invite,status:201});
    const code=await getProof(email,'invite');
    await newTailor.request('/api/v1/session');
    await newTailor.request('/akun/konfirmasi',{body:{code,name:'Penjahit uji',password}});
    await newTailor.request('/api/v1/provider/services',{body:{name:'Permak uji',description:'Layanan pengujian.',price:20000,active:true},status:201});
    const shopState=async() => (await operator.request('/api/v1/management')).shops.find(row=>row.id===shop.id);
    let b=await shopState();
    await client.request('/penjahit/'+b.slug,{raw:true,status:404});
    const moderation='/api/v1/management/shops/'+b.id;
    await operator.request(moderation,{body:{action:'publish',password,reason:'Katalog telah ditinjau.',revision:b.moderation_revision}});
    assert.match(await client.request('/penjahit/'+b.slug,{raw:true}),/Permak uji/);
    b=await shopState();
    await operator.request(moderation,{body:{action:'revoke',password,reason:'Selesai uji pencabutan.',revision:b.moderation_revision}});
    await newTailor.request('/api/v1/provider/services',{status:401});
    await newTailor.request('/api/v1/session',{body:{email,password},status:401});
    await client.request('/penjahit/'+b.slug,{raw:true,status:404});
    assert.ok((await operator.request('/api/v1/management')).events.some(item=>item.action==='ACCESS_REVOKED'));
  });

  await t.test('expiry, cash corrections and exceptional cancellation have separate state and audit',async() => {
    const {id}=await customer.request('/api/v1/inquiries',{body:createRequest(),status:201});
    const photo=await sharp({create:{width:10,height:10,channels:3,background:'#557950'}}).png().toBuffer();
    await customer.request('/api/v1/inquiries/'+id+'/photos',{body:photo,headers:{'content-type':'image/png'},status:201});
    const first=await newQuote(tailor,id,22000,1);
    await pool.query("UPDATE quotes SET expires_at=now()-interval '1 second' WHERE id=$1",[first.id]);
    assert.equal(await expireQuotes(pool),1);
    const expired=await details(customer,id);
    assert.equal(expired.inquiry.status,'EXPIRED');
    assert.equal(expired.events.at(-1).actor,'Sistem Merajut');
    const active=await newQuote(tailor,id,25000,expired.inquiry.revision);
    const accepted=await customer.request('/api/v1/quotes/'+active.id+'/decisions',{body:{decision:'ACCEPTED',version:2}});
    const path='/api/v1/provider/orders/'+accepted.orderId;
    await tailor.request(path+'/transitions',{body:{action:'start',revision:1}});
    await tailor.request(path+'/transitions',{body:{action:'ready',revision:2}});
    await foreignTailor.request(path+'/cash',{body:{action:'record',confirmed:'yes',revision:0},status:404});
    await tailor.request(path+'/cash',{body:{action:'record',confirmed:'yes',revision:0}});
    await tailor.request(path+'/cash',{body:{action:'record',confirmed:'yes',revision:0},status:409});
    assert.equal((await details(customer,id)).order.cash_receipts[0].amount,25000);
    await tailor.request(path+'/review',{body:{revision:3,reason:'Alasan pembatalan uji.'},status:201});
    const [review]= (await operator.request('/api/v1/management')).reviews;
    const decision='/api/v1/management/reviews/'+review.id;
    const decisionBody={action:'approve',password,reason:'Pembatalan disepakati.'};
    await operator.request(decision,{body:decisionBody,status:409});
    await tailor.request(path+'/cash',{body:{action:'void',revision:1,reason:'Koreksi penerimaan tunai.'}});
    await operator.request(decision,{body:decisionBody});
    assert.equal((await details(customer,id)).order.status,'CANCELLED');
    assert.ok((await details(customer,id)).order.cash_receipts[0].voidAt);
    await pool.query("UPDATE domain_events SET created_at=now()-interval '91 days' WHERE inquiry_id=$1 AND kind='CANCEL_APPROVED'",[id]);
    assert.equal((await retentionSweep(pool)).closed_photos,1);
    assert.equal((await details(customer,id)).photos.length,1);
    assert.equal((await retentionSweep(pool,true)).closed_photos,1);
    const retained=await details(customer,id);
    assert.equal(retained.photos.length,0);
    assert.equal(retained.order.status,'CANCELLED');
    assert.ok(retained.events.some(item=>item.kind==='CANCEL_APPROVED'));
  });

  await t.test('unlink requires ownership while preserving the original customer history',async() => {
    const {sender,threads}=await customer.request('/api/v1/intake');
    assert.equal(sender.bound,true);
    const thread=threads.find(item=>item.inquiry_id===convertedRequest);
    const path='/api/v1/intake/binding/unlink';
    await foreignCustomer.request(path,{body:{senderId:sender.id},status:404});
    await customer.request(path,{body:{senderId:sender.id}});
    assert.equal((await customer.request('/api/v1/intake')).sender.bound,false);
    assert.equal((await customer.request('/api/v1/intake/threads/'+thread.id)).thread.inquiry_id,convertedRequest);
    await foreignCustomer.request('/api/v1/intake/threads/'+thread.id,{status:404});
    assert.equal((await customer.request('/api/v1/messages')).enabled,false);
  });
});

test('admin dispatch, reassignment, fitting and verified website payment', async t => {
  const {pool}=await isolatedDatabase(t);
  await migrate(pool);
  const password=randomBytes(14).toString('hex');
  await seed(pool,password);
  const payments={mode:'sandbox',key:'synthetic-server-key',feeBps:750};
  const charges=new Map();
  let loseResponse=true;
  let loseStatus=false;
  const gateway=midtrans(payments,async(url,options)=>{
    assert.equal(options.headers.Authorization,'Basic '+Buffer.from(payments.key+':').toString('base64'));
    if (options.method==='POST') {
      const body=JSON.parse(options.body);
      assert.equal(body.bank_transfer.bank,'bni');
      const {order_id,gross_amount}=body.transaction_details;
      if (charges.has(order_id)) return Response.json({status_code:'406'});
      const result={order_id,gross_amount: gross_amount+'.00',currency:'IDR',payment_type:'bank_transfer',
        va_numbers:[{bank:'bni',va_number:'8800000000001'}],transaction_status:'pending',status_code:'201'};
      charges.set(order_id,result);
      if (loseResponse) { loseResponse=false; throw Error('Simulated lost response'); }
      return Response.json(result);
    }
    assert.match(url,/api\.sandbox\.midtrans\.com\/v2\/[\da-f-]+\/status$/);
    if (loseStatus) { loseStatus=false; throw Error('Simulated status timeout'); }
    return Response.json(charges.get(url.split('/').at(-2)));
  });
  const base=await serve(t,pool,{payments,gateway});
  const guest=browserClient(base);
  await guest.request('/api/v1/session');
  const [customer,other,admin,tailor]=await Promise.all(
    [seedEmails.customer,seedEmails.otherCustomer,seedEmails.operator,seedEmails.provider].map(async email=>{
      const client=browserClient(base);
      await client.request('/api/v1/session');
      await client.request('/api/v1/session',{body:{email,password}});
      return client;
    }));
  const read=(client,id)=>client.request('/api/v1/inquiries/'+id);
  const post=(client,path,body,status=200)=>client.request(path,{body,status});
  const submit=(client,path,body,status)=>client.request(path,{
    body:Buffer.from(new URLSearchParams(body).toString()), headers:{'content-type':'application/x-www-form-urlencoded'},
    status, raw:true
  });
  const page=(client,path)=>client.request(path,{raw:true});
  const service=(await guest.request('/api/v1/services')).find(row=>row.slug==='jahit-rina');
  const profile={name:'Mitra tanpa akun',area:'Semarang',description:'Jahit dan fitting dengan janji temu.',
    specialty:'Jahit jas',whatsapp:'081234567890'};
  const prefix='/api/v1/management';
  await post(guest,'/mitra/daftar',profile,202);
  await post(guest,'/mitra/daftar',profile,202);

  const invitePath='/pengelola/mitra/baru/whatsapp';
  assert.match(await page(admin,'/pengelola/mitra/baru'),/Minta data lewat WhatsApp/);
  await submit(customer,invitePath,{number:'0812 3456 7892'},403);
  await submit(tailor,invitePath,{number:'0812 3456 7892'},403);
  const invalidInvite=await submit(admin,invitePath,{number:'0812-invalid'},422);
  assert.match(invalidInvite,/Masukkan nomor WhatsApp yang valid/);
  assert.doesNotMatch(invalidInvite,/href="https:\/\/wa.me\//);
  const preview=await submit(admin,invitePath,{number:'0812 3456 7892'},200);
  const link=new URL(preview.match(/href="(https:\/\/wa\.me\/[^"\s]+)"/)[1]);
  assert.equal(link.pathname,'/6281234567892');
  const formText=link.searchParams.get('text');
  assert.match(formText,/Nomor WhatsApp untuk pesanan: \+6281234567892/);
  assert.match(formText,/\*2\. LAYANAN\*[\s\S]*Harga awal[\s\S]*Perkiraan durasi/);
  assert.match(formText,/Setuju profil dan layanan ditampilkan[\s\S]*Setuju menerima pesan koordinasi pesanan/);
  assert.match(formText,/Contoh pengisian layanan/);
  assert.match(preview,/name="whatsapp"[^>]*value="\+6281234567892"/);
  assert.equal((await pool.query('SELECT id FROM businesses WHERE whatsapp=$1',['6281234567892'])).rowCount,0);

  const manual=await post(admin,prefix+'/partners',{...profile,name:'Mitra tambahan',whatsapp:'081234567892'},201);
  assert.match(await page(admin,'/pengelola/mitra/'+manual.id),/Mitra tambahan[\s\S]*Marketplace[\s\S]*Draf/);
  const existingInvite=await submit(admin,invitePath,{number:'+62 812 3456 7892'},200);
  assert.ok(existingInvite.includes(`href="/pengelola/mitra/${manual.id}">Mitra tambahan</a>`));
  const pending=(await admin.request(prefix)).shops.filter(b=>b.whatsapp==='6281234567890');
  assert.equal(pending.length,1);
  const shop=pending[0];
  await post(admin,prefix+'/partners/'+shop.id,{...profile,revision:shop.moderation_revision});
  assert.match(await page(admin,'/pengelola/mitra/baru'),/Simpan mitra/);
  assert.match(await page(admin,'/pengelola/mitra/'+shop.id),/WhatsApp pribadi mitra/);
  const offer={name:'Setelan khusus',description:'Permak dan fitting jas.',active:true,price:35000};
  const replacementService=await post(admin,prefix+'/partners/'+shop.id+'/services',offer,201);
  await post(customer,prefix+'/partners/'+shop.id+'/services',offer,403);
  await post(admin,prefix+'/shops/'+shop.id,{action:'publish',password,revision:shop.moderation_revision+1,reason:'Profil sudah ditinjau.'});
  const publicPage=await page(guest,'/penjahit/'+shop.slug);
  assert.match(publicPage,/Jahit jas/);
  assert.doesNotMatch(publicPage,/6281234567890/);
  assert.equal((await pool.query('SELECT * FROM provider_memberships WHERE business_id=$1',[shop.id])).rowCount,0);
  await post(customer,'/akun/profil',{name:'Ayu QA',address:'Alamat sintetis',phone:'+62 812 3456 7891'});
  assert.match(await page(customer,'/akun/profil'),/Alamat sintetis/);
  const original=await post(customer,'/api/v1/inquiries',{key:randomUUID(),serviceId:service.id,quantity:2,
    description:'Pesanan jas sintetis.',requestedHandover:'delivery',fittingRequested:true},201);
  const cloth=await sharp({create:{width:10,height:10,channels:3,background:'#778899'}}).png().toBuffer();
  await customer.request('/api/v1/inquiries/'+original.id+'/photos',{
    body:cloth,headers:{'content-type':'image/png'},status:201
  });
  const detail=await read(customer,original.id);
  assert.equal(detail.inquiry.dispatch_state,'OPEN');
  assert.equal(detail.inquiry.requested_handover,'delivery');
  assert.equal(detail.inquiry.fitting_requested,true);
  assert.equal(Number(detail.inquiry.estimate),service.price_hint*2);
  const action=(id,kind)=>prefix+'/inquiries/'+id+'/'+kind;
  const quote={amount:81000,revision:1,eta:'2099-02-10',terms:'Antar setelah fitting.',validHours:48,handover:'delivery',
    fittingAt:'2099-02-08T11:00',fittingPlace:'Studio uji'};
  await post(admin,action(original.id,'quotes'),quote,409);
  await post(tailor,'/api/v1/provider/inquiries/'+original.id+'/quotes',quote,409);
  await post(admin,action(original.id,'dispatch'),{revision:1,state:'GROUP'});
  await post(admin,action(original.id,'dispatch'),{revision:2,state:'CONTACTED'});
  await post(admin,action(original.id,'dispatch'),{revision:3,state:'AVAILABLE'});
  const first=await post(admin,action(original.id,'quotes'),{...quote,revision:4},201);
  const decision=(q,value)=>post(customer,'/api/v1/quotes/'+q.id+'/decisions',{version:q.version,decision:value});
  await decision(first,'REJECTED');
  const switchPath='/api/v1/inquiries/'+original.id+'/reassign';
  const choice={revision:6,serviceId:replacementService.id};
  await post(other,switchPath,choice,404);
  const replacement=await post(customer,switchPath,choice,201);
  await post(customer,switchPath,choice,409);
  const id=replacement.id;
  const old=await read(customer,original.id);
  assert.equal(old.inquiry.replacement_id,id);
  assert.equal(old.quotes[0].status,'REJECTED');
  const replacementDetail=await read(customer,id);
  assert.equal(replacementDetail.inquiry.previous_inquiry_id,original.id);
  assert.equal(replacementDetail.photos.length,1);
  assert.equal(replacementDetail.inquiry.requested_handover,'delivery');
  assert.notEqual(replacementDetail.photos[0].id,detail.photos[0].id);
  await tailor.request('/api/v1/inquiries/'+id,{status:404});
  const adminPage=await page(admin,'/requests/'+id);
  assert.match(adminPage,/https:\/\/wa.me\/6281234567890\?text=/);
  assert.match(adminPage,/Alamat sintetis/);
  const groupDraft=decodeURIComponent(adminPage.match(/href="https:\/\/wa\.me\/\?text=([^"]+)"/)[1]);
  assert.match(groupDraft,/Setelan khusus/);
  assert.doesNotMatch(groupDraft,/Alamat sintetis|Pesanan jas sintetis|081234567891/);
  assert.doesNotMatch(await page(customer,'/requests/'+id),/wa.me\/6281234567890/);
  await post(admin,action(id,'dispatch'),{revision:1,state:'AVAILABLE'});
  await post(admin,action(id,'quotes'),{...quote,revision:2,fittingPlace:''},422);
  const finalQuote=await post(admin,action(id,'quotes'),{...quote,revision:2},201);
  const {orderId}=await decision(finalQuote,'ACCEPTED');
  const accepted=(await read(customer,id)).order;
  assert.equal(accepted.handover,'delivery');
  assert.equal(new Date(accepted.fitting_at).toISOString(),'2099-02-08T04:00:00.000Z');
  assert.match(await page(customer,'/requests/'+id),/Studio uji/);
  const checkout='/api/v1/orders/'+orderId+'/checkout';
  const fitting='/api/v1/orders/'+orderId+'/fitting';
  const change=(action,revision,status=200,detail)=>post(admin,prefix+'/orders/'+orderId+'/transitions',{action,revision,detail},status);
  await post(customer,checkout,{},409);
  assert.match(await submit(customer,checkout,{},409),
    /id="pembayaran"[\s\S]*Harga disepakati[\s\S]*Tagihan tersedia setelah jahitan ditandai siap/);
  await post(other,fitting,{action:'request',revision:1,note:'Sabtu pagi.'},404);
  assert.equal((await post(customer,fitting,{action:'request',revision:1,note:'Sabtu pagi.'})).fittingState,'REQUESTED');
  await post(admin,fitting,{action:'propose',revision:1,fittingAt:'2099-02-09T09:00',fittingPlace:'Studio uji'},409);
  await post(admin,fitting,{action:'propose',revision:2,fittingAt:'2000-02-09T09:00',fittingPlace:'Studio uji'},422);
  await post(admin,fitting,{action:'propose',revision:2,fittingAt:'2099-02-09T09:00',fittingPlace:'Studio uji'});
  assert.ok((await admin.request(prefix+'?filter=quotes')).queue.some(row=>row.id===id));
  assert.match(await page(customer,'/requests/'+id),/Setujui jadwal fitting/);
  const updated=(await read(customer,id)).order;
  assert.equal(updated.amount,81000);
  assert.equal(new Date(updated.fitting_at).toISOString(),'2099-02-09T02:00:00.000Z');
  await post(customer,fitting,{action:'confirm',revision:3});
  await change('start',4);
  await change('ready',5,409);
  await post(admin,fitting,{action:'done',revision:5});
  await change('ready',6);
  await change('complete',7,409);
  await change('ship',7,409,'Kurir uji · nomor 81');
  await post(other,checkout,{},404);
  const checkoutError=await submit(customer,checkout,{amount:1},503);
  assert.match(checkoutError,/id="pembayaran"[\s\S]*81\.000[\s\S]*role="alert">Tagihan belum bisa dimuat/);
  assert.match(checkoutError,/Muat ulang tagihan/);
  const firstPayment=(await read(customer,id)).order.payment.id;
  await Promise.all([post(customer,checkout,{}),post(customer,checkout,{})]);
  assert.equal(charges.size,1);
  const attempt=(await read(customer,id)).order.payment;
  assert.equal(attempt.id,firstPayment);
  assert.equal(attempt.amount,81000);
  assert.equal(attempt.fee,6075);
  assert.equal(attempt.va_number,'8800000000001');
  const check='/api/v1/payments/'+attempt.id+'/check';
  await post(other,check,{},404);
  const pendingPage=await page(customer,'/requests/'+id);
  assert.match(pendingPage,/transfer uji di simulator Midtrans/);
  assert.match(pendingPage,/check#pembayaran/);
  assert.doesNotMatch(pendingPage,/Buat tagihan pembayaran|Buat tagihan baru/);
  loseStatus=true;
  const checkError=await submit(customer,check,{},503);
  assert.match(checkError,/id="pembayaran"[\s\S]*81\.000[\s\S]*role="alert">Status pembayaran belum bisa diperiksa/);
  assert.deepEqual((await read(customer,id)).order.payment,attempt);
  assert.ok((await admin.request(prefix+'?filter=payment')).queue.some(row=>row.id===id));
  const pendingCheck=await post(admin,check,{action:'confirm'});
  assert.equal(pendingCheck.state,'PENDING');
  charges.get(attempt.id).transaction_status='expire';
  charges.get(attempt.id).status_code='407';
  assert.equal((await post(admin,check,{})).state,'FAILED');
  assert.match(await page(customer,'/requests/'+id),/Tagihan sebelumnya sudah ditutup[\s\S]*Buat tagihan baru/);
  await post(customer,checkout,{});
  const invoice=(await read(customer,id)).order.payment;
  assert.notEqual(invoice.id,attempt.id);
  assert.equal(invoice.amount,attempt.amount);
  assert.equal(invoice.fee,attempt.fee);
  const settled=charges.get(invoice.id);
  settled.status_code='200';
  settled.transaction_status='settlement';
  const callback=async body=>fetch(base+'/webhooks/midtrans',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  assert.equal((await callback({...settled,signature_key:'0'.repeat(128)})).status,403);
  const signature=createHash('sha512').update(invoice.id+'200'+'81000.00'+payments.key).digest('hex');
  settled.gross_amount='1.00';
  await post(admin,'/api/v1/payments/'+invoice.id+'/check',{},503);
  settled.gross_amount='81000.00';
  for (let n=0;n<2;n++) assert.equal((await callback({...settled,signature_key:signature})).status,200);
  const search = await admin.request(prefix+'?q='+encodeURIComponent('#'+id.slice(0,8).toUpperCase()));
  assert.deepEqual(search.queue.map(row=>row.id),[id]);
  assert.equal(search.counts.handover,1);
  await change('complete',7,409);
  await change('ship',7,200,'Kurir uji · nomor 81');
  await change('ship',8,409,'Kurir uji · nomor 81');
  assert.match(await page(customer,'/requests/'+id),/Dalam pengiriman/);
  await change('complete',8);
  await post(customer,'/api/v1/orders/'+orderId+'/complaint',{note:'Periksa jahitan lengan.'});
  assert.ok((await admin.request(prefix+'?filter=complaints')).queue.some(row=>row.id===id));
  const followed=(await admin.request(prefix+'?filter=follow-up&q='+id.slice(0,8))).queue;
  assert.deepEqual(followed.map(row=>[row.id,row.queue_stage,row.follow_up_priority]),[[id,'history',1]]);
  await post(admin,'/api/v1/orders/'+orderId+'/complaint',{note:'Jadwal perbaikan disepakati.'});
  const completed=await read(customer,id);
  assert.equal(completed.events.filter(e=>e.kind==='PAYMENT_PAID').length,1);
  assert.equal(completed.order.payment.state,'PAID');
  assert.equal(completed.order.resolution,'Jadwal perbaikan disepakati.');
  const performance=(await admin.request(prefix)).performance.find(s=>s.service_id===replacementService.id);
  assert.equal(performance.completed,1);
  assert.ok((await admin.request(prefix+'?filter=history')).queue.some(row=>row.id===id));
  assert.equal(Number(performance.test_revenue),6075);
  assert.equal(Number(performance.revenue),0);
  assert.match(await page(guest,'/penjahit/'+shop.slug),/1 pesanan selesai/i); // shown as the "1 Pesanan Selesai" pill
  const another=await post(customer,'/api/v1/inquiries',{key:randomUUID(),serviceId:service.id,description:'Permintaan kedua sintetis.'},201);
  await post(admin,action(another.id,'dispatch'),{revision:1,state:'UNAVAILABLE'});
  await post(admin,action(another.id,'reassign'),{serviceId:replacementService.id,revision:2},201);
  assert.match(await page(customer,'/requests/'+another.id),/Buka permintaan baru/);
  const ownPerformance=(await tailor.request('/api/v1/provider/workspace')).performance;
  assert.ok(ownPerformance.some(row=>row.service_id===service.id));
  assert.ok(ownPerformance.every(row=>row.service_id!==replacementService.id));
});

test('admin follow-up prioritizes actionable orders across search and pages', async t => {
  const { pool } = await isolatedDatabase(t);
  await migrate(pool);
  const password = randomBytes(18).toString('hex');
  await seed(pool, randomBytes(18).toString('hex'));
  await seedWorkday(pool, seedEmails.customer);
  const readOrders = async () => (await pool.query(`SELECT o.id, o.inquiry_id, o.status, o.revision,
    o.eta::text, o.fitting_state, i.customer_id, i.service_id
    FROM orders o JOIN inquiries i ON i.id=o.inquiry_id ORDER BY o.id`)).rows;
  const original = await readOrders();
  await seed(pool, password);
  await seedWorkday(pool, seedEmails.customer);
  assert.deepEqual(await readOrders(), original);

  const base = await serve(t, pool);
  const [customer, admin, tailor] = await Promise.all(
    [seedEmails.customer, seedEmails.operator, seedEmails.provider].map(async email => {
      const client = browserClient(base);
      await client.request('/api/v1/session');
      await client.request('/api/v1/session', { body: { email, password } });
      return client;
    }));
  const manager = (await pool.query('SELECT id, role FROM users WHERE email=$1', [seedEmails.operator])).rows[0];
  manager.manager = true;
  const complainant = original.find(order => order.status === 'READY');
  const fitting = original.find(order => order.fitting_state === 'SCHEDULED');
  const [late, dueToday] = original.filter(order => order.status === 'IN_PROGRESS');
  const actor = { id: late.customer_id, role: 'customer' };
  const more = [];
  for (let index = 0; index < 24; index += 1) {
    const inquiry = await createInquiry(pool, actor, {
      key: randomUUID(), serviceId: late.service_id, description: 'Pesanan antrean uji ' + (index + 1)
    });
    await updateDispatch(pool, manager, inquiry.id, { state: 'AVAILABLE', revision: 1 });
    const quote = await issueQuote(pool, manager, inquiry.id, {
      amount: 35000, revision: 2, eta: '2099-01-15', terms: 'Ambil di studio.', validHours: 72, handover: 'pickup'
    }, 'disabled');
    const { orderId } = await decideQuote(pool, actor, quote.id, { decision: 'ACCEPTED', version: quote.version });
    more.push({ id: inquiry.id, orderId });
  }
  await pool.query("UPDATE orders SET eta=(now() AT TIME ZONE 'Asia/Jakarta')::date-1 WHERE id=ANY($1)",
    [[late.id, fitting.id, complainant.id, ...more.map(order => order.orderId)]]);
  await pool.query("UPDATE orders SET eta=(now() AT TIME ZONE 'Asia/Jakarta')::date WHERE id=$1", [dueToday.id]);
  await pool.query("UPDATE inquiries SET created_at='2000-01-02T00:00:00Z' WHERE id=ANY($1)", [more.map(order => order.id)]);
  await pool.query("UPDATE inquiries SET created_at='2000-01-01T00:00:00Z' WHERE id=$1", [late.inquiry_id]);

  const path = '/api/v1/management?filter=follow-up';
  const complaint = '/api/v1/orders/'+complainant.id+'/complaint';
  const appointment = '/api/v1/orders/'+fitting.id+'/fitting';
  const byOrder = id => admin.request(path+'&q='+encodeURIComponent('#'+id.slice(0,8)));
  await customer.request(path, { status: 403 });
  await tailor.request(path, { status: 403 });
  assert.equal((await byOrder(complainant.inquiry_id)).counts['follow-up'], 0);
  assert.equal((await byOrder(dueToday.inquiry_id)).counts['follow-up'], 0);
  await customer.request(complaint, { body: { note: 'Mohon periksa kembali kelim pakaian.' } });
  await customer.request(appointment, { body: { action: 'request', revision: fitting.revision, note: 'Mohon jadwal sore.' } });
  const requested = (await byOrder(fitting.inquiry_id)).queue[0];
  assert.deepEqual([requested.follow_up_priority, requested.fitting_state], [2, 'REQUESTED']);
  await admin.request(appointment, {
    body: { action: 'propose', revision: fitting.revision+1, fittingAt: '2099-01-14T14:00', fittingPlace: 'Studio uji' }
  });
  assert.equal((await byOrder(fitting.inquiry_id)).queue[0].follow_up_priority, 3);
  await pool.query("UPDATE orders SET fitting_at=now()-interval '1 hour' WHERE id=$1", [fitting.id]);
  assert.equal((await byOrder(fitting.inquiry_id)).queue[0].follow_up_priority, 2);
  await admin.request(appointment, {
    body: { action: 'propose', revision: fitting.revision+2, fittingAt: '2099-01-15T14:00', fittingPlace: 'Studio uji' }
  });
  await customer.request(appointment, { body: { action: 'confirm', revision: fitting.revision+3 } });
  await pool.query("UPDATE orders SET fitting_at=now()-interval '1 hour' WHERE id=$1", [fitting.id]);

  const first = await admin.request(path);
  const second = await admin.request(path+'&page=2');
  assert.deepEqual([first.counts['follow-up'], second.counts['follow-up']], [27, 27]);
  assert.deepEqual([first.queue.length, second.queue.length, first.nextPage, second.nextPage], [25, 2, true, false]);
  assert.deepEqual([...first.queue, ...second.queue].map(row => row.id),
    [complainant.inquiry_id, fitting.inquiry_id, late.inquiry_id, ...more.map(order => order.id).sort()]);
  assert.ok(first.queue[0].complaint_at);
  assert.deepEqual(first.queue.slice(0,3).map(row => row.follow_up_priority), [1,2,3]);
  assert.equal((await byOrder(fitting.inquiry_id)).counts['follow-up'], 1);
  const html = await admin.request('/pengelola?filter=follow-up', { raw: true });
  assert.match(html,/Perlu tindak lanjut/);
  assert.match(html,/Keluhan terbuka[\s\S]*Diajukan .* WIB/);
  assert.match(html,/Waktu fitting sudah lewat[\s\S]*Jadwal fitting · .* WIB/);
  assert.match(html,/Lewat perkiraan selesai/);

  await admin.request(complaint, { body: { note: 'Perbaikan sudah dijadwalkan.' } });
  await admin.request(appointment, { body: { action: 'done', revision: fitting.revision+4 } });
  assert.equal((await byOrder(complainant.inquiry_id)).counts['follow-up'], 0);
  assert.equal((await byOrder(fitting.inquiry_id)).queue[0].follow_up_priority, 3);
});

test('RFC-0004 dispatch authorization, queue recovery and signed replies', async t => {
  const {pool} = await isolatedDatabase(t);
  await migrate(pool);
  const password = randomBytes(20).toString('hex');
  await seed(pool,password);
  const groupChat = '120363000000000001@g.us';
  const phone = '6281200000001';
  const directChat = phone+'@c.us';
  const secret = randomBytes(32).toString('hex');
  const settings = dispatchSettings({MERAJUT_ENV:'test',DISPATCH_WHATSAPP_MODE:'mock',
    OPENWA_GROUP_CHAT_ID:groupChat,OPENWA_WEBHOOK_SECRET:secret});
  const sender = mockDispatchGateway();
  const base = await serve(t,pool,{dispatch:settings});
  const [admin,customer,tailor] = [browserClient(base),browserClient(base),browserClient(base)];
  for (const [client,email] of [[admin,seedEmails.operator],[customer,seedEmails.customer],[tailor,seedEmails.provider]]) {
    await client.request('/api/v1/session');
    await client.request('/api/v1/session',{body:{email,password}});
  }
  const {rows:[service]} = await pool.query(`SELECT s.id,s.business_id,s.name FROM services s JOIN businesses b ON b.id=s.business_id
    WHERE b.slug='jahit-rina' ORDER BY s.name LIMIT 1`);
  await pool.query('UPDATE businesses SET whatsapp=$2 WHERE id=$1',[service.business_id,phone]);
  const newRequest = async () => (await customer.request('/api/v1/inquiries',{status:201,body:{
    key:randomUUID(),serviceId:service.id,quantity:2,description:'PRIVATE-ORDER-NOTE',fitNotes:'PRIVATE-MEASUREMENTS',desiredDate:'2099-12-10'
  }})).id;
  const requestId = await newRequest();
  const path = id => '/api/v1/management/inquiries/'+id+'/whatsapp-dispatches';
  const permission = '/api/v1/management/partners/'+service.business_id+'/whatsapp-permission';
  const partnerPage = () => admin.request('/pengelola/mitra/'+service.business_id,{raw:true});
  const consentChecked = /name="confirmed" value="yes" checked/;
  const groupChecked = /name="groupMember" value="yes" checked/;
  const approval = {action:'grant',version:0,evidence:'Synthetic consent fixture',confirmed:'yes'};
  const preview = async (id,channel) => (await admin.request(path(id))).previews.find(item=>item.channel===channel);
  const approve = (id,body,status=202) => admin.request(path(id),{body,status});
  assert.match((await preview(requestId,'partner')).reason,/Persetujuan/);
  await customer.request(path(requestId),{status:403});
  await tailor.request(path(requestId),{status:403});
  await customer.request('/pengelola/whatsapp',{raw:true,status:403});
  await tailor.request('/pengelola/whatsapp',{raw:true,status:403});
  const beforeApproval = await partnerPage();
  assert.doesNotMatch(beforeApproval,consentChecked);
  assert.match(beforeApproval,/name="groupMember" value="yes" disabled/);
  await admin.request('/api/v1/management/whatsapp/group-permission',{body:approval});
  const alias = '73520000000000@lid';
  await admin.request(permission,{body:{...approval,groupMember:'yes',senderAlias:alias}});
  const approvedPage = await partnerPage();
  assert.match(approvedPage,consentChecked);
  assert.match(approvedPage,groupChecked);
  assert.match(await admin.request('/pengelola/operasional',{raw:true}),consentChecked);
  const group = await preview(requestId,'group');
  const partner = await preview(requestId,'partner');
  assert.equal(group.reason,null);
  assert.equal(partner.reason,null);
  assert.match(partner.masked,/0001$/);
  assert.match(partner.text,/2099-12-10/);
  const reference = requestId.slice(0,8).toUpperCase();
  assert.ok(group.text.includes('```\n'+reference+'\n```'));
  assert.match(partner.text,/Bersedia menerima pesanan: YA \/ TIDAK[\s\S]*Harga tetap \(Rp\):/);
  assert.match(partner.text,/\*Contoh pengisian\*\n[\s\S]*> Harga tetap \(Rp\): Rp50\.000/);
  assert.doesNotMatch(partner.text,/Status penawaran|KONFIRMASI\*\n|Dari Web ke Chat/);
  assert.doesNotMatch(group.text,/Harga tetap \(Rp\)/);
  assert.doesNotMatch(group.text+partner.text,/PRIVATE-|6281200000001/);
  const page = await admin.request('/requests/'+requestId,{raw:true});
  assert.match(page,/Konfirmasi kirim/);
  assert.match(page,/Simulasi WhatsApp/);
  await tailor.request(path(requestId),{body:partner,status:403});
  const replies = await Promise.all([approve(requestId,group),approve(requestId,group)]);
  assert.equal(replies[0].id,replies[1].id);
  assert.equal(replies.filter(result=>result.replayed).length,1);
  await approve(requestId,partner,409);
  const direct = await approve(requestId,await preview(requestId,'partner'));
  assert.equal(await processDispatch(pool,settings,sender),true);
  assert.equal(await processDispatch(pool,settings,sender),true);
  assert.equal(await processDispatch(pool,settings,sender),false);

  const callback = async (event,data,{key=randomUUID(),sessionId=settings.sessionId,signature,status=204,timestamp=new Date().toISOString()}={}) => {
    const body = Buffer.from(JSON.stringify({event,data,timestamp,idempotencyKey:key,sessionId}));
    await admin.request('/webhooks/openwa',{body,status,raw:true,headers:{'x-openwa-signature':signature ||
      'sha256='+createHmac('sha256',secret).update(body).digest('hex')}});
  };
  const outbound = {chatId:directChat,messageId:'mock-'+direct.id};
  await callback('message.ack',{...outbound,status:'read'},{signature:'wrong',status:401});
  await callback('message.ack',{...outbound,status:'read'},{sessionId:'other-session'});
  await callback('message.ack',{...outbound,status:'read'},{timestamp:'2000-01-01T00:00:00Z'});
  await callback('message.ack',{...outbound,status:'read'},{key:'read'});
  await callback('message.ack',{...outbound,status:'read'},{key:'read'});
  await callback('message.ack',{...outbound,chatId:alias,status:'delivered'});
  await callback('message.failed',outbound);
  const reply = {id:'reply-1',chatId:alias,from:alias,type:'text',fromMe:false,timestamp:Math.floor(Date.now()/1000),
    body:requestId.slice(0,8)+' <em>tersedia</em>'};
  await callback('message.received',reply);
  await callback('message.received',reply);
  await callback('message.received',{...reply,id:'reply-2',body:'Referensi belum diketahui'});
  await callback('message.received',{...reply,id:'reply-3',from:'6281200000999@c.us',body:'DROP-UNAPPROVED-SENDER'});
  await callback('message.received',{...reply,id:'reply-4',fromMe:true,body:'DROP-OWN-MESSAGE'});
  for (let count=0; await processDispatchInbox(pool); count++) assert.ok(count<10);
  const history = await admin.request(path(requestId));
  assert.equal(history.history.find(job=>job.id===direct.id).delivery_level,3);
  assert.equal(history.history.find(job=>job.id===direct.id).state,'SENT');
  assert.equal(history.replies.length,1);
  assert.equal(history.followups.some(item=>item.purpose==='group_taken'),false);
  const repliedPage = await admin.request('/requests/'+requestId,{raw:true});
  assert.match(repliedPage,/Balasan WhatsApp diterima/);
  assert.match(repliedPage,/href="#balasan-whatsapp">Tinjau balasan/);
  assert.match(repliedPage,/id="balasan-whatsapp"[\s\S]*&lt;em&gt;tersedia&lt;\/em&gt;[\s\S]*value="AVAILABLE">Penjahit bersedia/);
  assert.doesNotMatch(repliedPage,/id="editor-penawaran"/);
  assert.doesNotMatch(await customer.request('/requests/'+requestId,{raw:true}),/Riwayat WhatsApp|tersedia&lt;|Balasan WhatsApp diterima/);
  const customerPath = '/requests/'+requestId;
  const receive = async (id,body,chatId=alias) => {
    await callback('message.received',{...reply,id,body,chatId,author:alias,timestamp:Math.floor(Date.now()/1000)});
    assert.equal(await processDispatchInbox(pool),true);
  };
  const filledForm = template => template
    .replace('Bersedia menerima pesanan: YA / TIDAK','Bersedia menerima pesanan: YA')
    .replace('Harga tetap (Rp):','Harga tetap (Rp): Rp50.000')
    .replace('Perkiraan selesai (tanggal):','Perkiraan selesai (tanggal): 11/12/2099')
    .replace('Estimasi durasi (hari):','Estimasi durasi (hari): 4')
    .replace('Perlu fitting: YA / TIDAK','Perlu fitting: YA')
    .replace('Catatan fitting:','Catatan fitting: Datang untuk pengukuran')
    .replace('Cara serah terima: AMBIL / KIRIM','Cara serah terima: KIRIM')
    .replace('Catatan tambahan:','Catatan tambahan: Jahitan dikirim setelah pembayaran terverifikasi.');
  await receive('quote-first-contact',filledForm(partner.text));
  const firstReplyPage = await admin.request(customerPath,{raw:true});
  assert.match(firstReplyPage,/Mitra sudah mengirim penawaran/);
  assert.doesNotMatch(firstReplyPage,/id="editor-penawaran"/);
  const {rows:[manager]} = await pool.query('SELECT id,role,true AS manager FROM users WHERE email=$1',[seedEmails.operator]);
  const readPanel = () => dispatchPanel(pool,manager,requestId,settings);
  await admin.request('/api/v1/management/inquiries/'+requestId+'/dispatch',{
    body:{revision:history.previews[0].revision,state:'AVAILABLE'}
  });
  const groupJobs = () => readPanel().then(panel => panel.history.filter(job=>job.purpose==='group_taken'));
  const [taken] = await groupJobs();
  assert.equal(taken.state,'QUEUED');
  assert.equal(taken.context_key,replies[0].id);
  assert.equal(taken.recipient,groupChat);
  assert.match(taken.rendered_text,/PESANAN SUDAH DIAMBIL[\s\S]*\bchat pribadi\b/);
  assert.ok(taken.rendered_text.includes('```\n'+reference+'\n```'));
  assert.doesNotMatch(taken.rendered_text,/PRIVATE-|6281200000001|Jahit Rina|Rp50/);
  await assert.rejects(updateDispatch(pool,manager,requestId,{revision:taken.approved_revision,state:'AVAILABLE'},settings),/sudah dicatat/);
  await assert.rejects(updateDispatch(pool,manager,requestId,{revision:taken.approved_revision,state:'GROUP'},settings),/sudah diambil/);
  assert.equal(await processDispatch(pool,settings,sender),true);
  assert.equal(await processDispatch(pool,settings,sender),false);
  assert.deepEqual((await groupJobs()).map(job=>job.state),['SENT']);
  const quotePage = await admin.request('/requests/'+requestId,{raw:true});
  assert.match(quotePage,/id="editor-penawaran"/);
  assert.match(quotePage,/href="#editor-penawaran">Susun penawaran/);
  assert.match(quotePage,/id="editor-penawaran"[\s\S]*Balasan WhatsApp dari Jahit Rina[\s\S]*Harga tetap \(Rp\): Rp50\.000/);
  assert.match(quotePage,/name="itemPrice"[^>]*value="50000"/);
  assert.match(quotePage,/Mitra meminta fitting/);
  assert.match(quotePage,/Kabari grup pesanan sudah diambil · Diterima gateway/);
  assert.doesNotMatch(quotePage,/Balasan WhatsApp diterima|Bagikan ke grup WhatsApp/);
  const followups = async () => (await readPanel()).followups;
  const draft = async purpose => (await followups()).find(message=>message.purpose===purpose);
  const sendFollowup = async purpose => {
    const message = await draft(purpose);
    assert.ok(message, purpose);
    assert.equal(message.reason,null);
    assert.equal(message.channel,'partner');
    assert.equal(message.recipient,directChat);
    assert.doesNotMatch(message.text,/PRIVATE-|Studio uji|50000|6281200000001/);
    const saved = await approve(requestId,message);
    assert.equal(await processDispatch(pool,settings,sender),true);
    assert.equal((await readPanel()).history.find(job=>job.id===saved.id).state,'SENT');
    return saved.id;
  };
  const quoteRequest = await draft('quote_request');
  assert.ok(quoteRequest.text.includes(`📋 *Referensi:* ${reference}`));
  assert.match(quoteRequest.text,/Bersedia menerima pesanan: YA\n/);
  await approve(requestId,{...quoteRequest,channel:'group'},409);
  const requested = await sendFollowup('quote_request');
  assert.match((await draft('quote_request')).reason,/sudah tercatat/);
  const form = `KODE: ${reference}
ITEM: Permak dua celana | 2 | 20000
ITEM: Penyesuaian pola | 1 | 10000
SELESAI: 2099-12-11
BERLAKU: 36
SERAH_TERIMA: KIRIM
FITTING: 2099-12-10 10:00
LOKASI_FITTING: Studio uji
CATATAN: Jahitan dikirim setelah pembayaran terverifikasi.`;
  await receive('quote-code-only',reference);
  assert.equal((await readPanel()).quoteReply.reply.dispatch_id,direct.id);
  await receive('quote-group',form,groupChat);
  assert.equal((await readPanel()).quoteReply.reply.dispatch_id,direct.id);
  assert.equal((await readPanel()).replies.find(item=>item.provider_message_id==='quote-group').dispatch_id,replies[0].id);
  await receive('quote-wrong-reference',form.replace(reference,reference==='00000000' ? 'FFFFFFFF' : '00000000'));
  assert.equal((await readPanel()).quoteReply.reply.dispatch_id,direct.id);
  await receive('quote-invalid',filledForm(quoteRequest.text).replace('Rp50.000','Rp50,00'));
  assert.match(await admin.request(customerPath,{raw:true}),/Balasan formulir WhatsApp belum bisa diisikan/);
  assert.equal((await readPanel()).quoteReply.draft,null);
  await receive('quote-only-example',quoteRequest.text.replace('Perlu fitting: YA / TIDAK','Perlu fitting: YA')
    .replace('Cara serah terima: AMBIL / KIRIM','Cara serah terima: AMBIL'));
  assert.equal((await readPanel()).quoteReply.draft,null);
  const declined = partner.text.replace('Bersedia menerima pesanan: YA / TIDAK','Bersedia menerima pesanan: TIDAK');
  await receive('quote-declined',declined);
  assert.equal((await readPanel()).quoteReply.declined,true);
  assert.equal((await readPanel()).quoteReply.draft,null);
  await receive('quote-no-fitting',form.replace('2099-12-10 10:00','TIDAK').replace('Studio uji','-'));
  const withoutFitting = (await readPanel()).quoteReply.draft;
  assert.equal(withoutFitting.fittingAt,'');
  assert.equal(withoutFitting.fittingPlace,'');
  assert.equal(withoutFitting.items.length,2);
  await receive('quote-compact',`REF: ${reference}\nTERIMA: YA\nHARGA: 50000\nSELESAI: 2099-12-11\nDURASI_HARI: 4\nFITTING: YA\nCATATAN_FITTING: Datang untuk pengukuran\nCATATAN: Bahan dibawa pelanggan\nSTATUS: AJUKAN`);
  assert.equal((await readPanel()).quoteReply.fittingPending,true);
  await receive('quote-complete',filledForm(quoteRequest.text)
    .replace('*Contoh pengisian*','Contoh pengisian')
    .replaceAll('\n> ','\n')
    .replace('Jadwal fitting (WIB):','Jadwal fitting (WIB): 10/12/2099 10:00')
    .replace('Lokasi fitting:','Lokasi fitting: Studio uji'));
  await receive('quote-regular-message',`Terima kasih ${reference}`);
  const imported = (await readPanel()).quoteReply;
  assert.equal(imported.reply.dispatch_id,requested);
  const fields = imported.draft;
  assert.deepEqual(fields.items,[{name:service.name,quantity:1,unitPrice:50000}]);
  const filledPage = await admin.request(customerPath,{raw:true});
  assert.match(filledPage,/Formulir terisi dari balasan WhatsApp mitra/);
  assert.match(filledPage,/name="itemPrice"[^>]*value="50000"/);
  assert.match(filledPage,/name="eta" value="2099-12-11"/);
  assert.match(filledPage,/name="validHours" value="48"/);
  assert.match(filledPage,/<option value="delivery" selected>/);
  assert.match(filledPage,/name="fittingAt" value="2099-12-10T10:00"/);
  assert.match(filledPage,/name="fittingPlace"[^>]*value="Studio uji"/);
  assert.match(filledPage,/name="terms"[^>]*>Jahitan dikirim setelah pembayaran terverifikasi\./);
  assert.doesNotMatch(await customer.request(customerPath,{raw:true}),/Studio uji|Penyesuaian pola|Formulir terisi/);
  assert.equal((await customer.request('/api/v1/inquiries/'+requestId)).quotes.length,0);
  const post = new URLSearchParams({revision:fields.revision,eta:fields.eta,validHours:fields.validHours,
    handover:fields.handover,fittingAt:fields.fittingAt,fittingPlace:fields.fittingPlace,terms:fields.terms});
  for (const item of fields.items) {
    post.append('itemName',item.name);
    post.append('itemQuantity',item.quantity);
    post.append('itemPrice',item.unitPrice);
  }
  await admin.request('/api/v1/management/inquiries/'+requestId+'/quotes',{status:303,raw:true,
    body:Buffer.from(post.toString()),headers:{'content-type':'application/x-www-form-urlencoded'}});
  const {rows:[outgoingQuote]} = await pool.query('SELECT id,version,amount FROM quotes WHERE inquiry_id=$1',[requestId]);
  assert.equal(outgoingQuote.amount,50000);
  assert.equal(await draft('quote_request'),undefined);
  const sharedPage = await admin.request(customerPath,{raw:true});
  assert.ok(sharedPage.includes('id="quote-share-link">'+base+customerPath));
  assert.match(sharedPage,/Salin tautan penawaran/);
  assert.doesNotMatch(await customer.request(customerPath,{raw:true}),/quote-share-link|&lt;em&gt;tersedia&lt;/);
  const visitor = browserClient(base);
  const redirect = await visitor.request(customerPath,{raw:true,status:302});
  assert.ok(redirect.includes('/login?next='+encodeURIComponent(customerPath)));
  const login = await visitor.request('/login?next='+encodeURIComponent(customerPath),{raw:true});
  assert.ok(login.includes('name="next" value="'+customerPath+'"'));
  await visitor.request('/api/v1/session',{body:{email:seedEmails.otherCustomer,password}});
  await visitor.request(customerPath,{raw:true,status:404});
  const inbox = await admin.request('/pengelola/whatsapp',{raw:true});
  assert.match(inbox,/Referensi belum diketahui/);
  assert.doesNotMatch(inbox,/DROP-UNAPPROVED-SENDER|DROP-OWN-MESSAGE/);

  const accepted = await customer.request('/api/v1/quotes/'+outgoingQuote.id+'/decisions',{
    body:{version:outgoingQuote.version,decision:'ACCEPTED'}
  });
  const orderPath = '/api/v1/management/orders/'+accepted.orderId+'/transitions';
  const order = async () => (await customer.request('/api/v1/inquiries/'+requestId)).order;
  const transition = async (action,detail) => admin.request(orderPath,{body:{action,revision:(await order()).revision,detail}});
  const startWork = await draft('start_work');
  assert.match(startWork.text,/\*Perkiraan selesai:\* 11 Des 2099\n[\s\S]*Pelanggan telah menyetujui/);
  assert.ok(startWork.text.includes('```\n'+reference+'\nSiap mulai: DD/MM/YYYY\n```'));
  assert.ok(startWork.text.includes('```\n'+reference+'\nUsulan mulai: DD/MM/YYYY\nCatatan:'));
  const fittingNotice = await draft('fitting');
  assert.match(fittingNotice.text,/\*Jadwal fitting:\* .* WIB/);
  assert.ok(fittingNotice.text.includes('```\n'+reference+'\nSaya siap untuk jadwal fitting tersebut.\n```'));
  assert.ok(fittingNotice.text.includes('```\n'+reference+'\nUsulan fitting: DD/MM/YYYY HH:mm WIB\n```'));
  await sendFollowup('fitting');
  const staleStart = await approve(requestId,await draft('start_work'));
  await transition('start');
  await processDispatch(pool,settings,{...sender,send:async()=>assert.fail('Outdated start message must not be sent')});
  assert.equal((await readPanel()).history.find(job=>job.id===staleStart.id).state,'CANCELLED');
  const progressPage = await admin.request(customerPath,{raw:true});
  assert.match(progressPage,/<strong>MERAJUT — KABAR PENGERJAAN<\/strong>/);
  assert.match(progressPage,/<strong>Perkiraan selesai:<\/strong> 11 Des 2099/);
  assert.ok(progressPage.includes('<pre><code>'+reference+'\nJahitan sudah siap.</code></pre>'));
  await sendFollowup('work_update');
  assert.equal(await draft('overdue'),undefined);
  await pool.query("UPDATE orders SET eta=(now() AT TIME ZONE 'Asia/Jakarta')::date WHERE id=$1",[accepted.orderId]);
  assert.equal(await draft('overdue'),undefined);
  await pool.query("UPDATE orders SET eta=(now() AT TIME ZONE 'Asia/Jakarta')::date-1 WHERE id=$1",[accepted.orderId]);
  assert.match((await draft('overdue')).text,/sudah terlewati[\s\S]*Perkiraan selesai terbaru: DD\/MM\/YYYY/);
  await sendFollowup('overdue');
  assert.equal(await draft('work_update'),undefined);
  await admin.request('/api/v1/orders/'+accepted.orderId+'/fitting',{body:{action:'done',revision:(await order()).revision}});
  await transition('ready');
  assert.equal(await draft('paid'),undefined);
  assert.equal(await draft('handover'),undefined);
  assert.match((await draft('await_payment')).text,/MENUNGGU PEMBAYARAN[\s\S]*Baik, saya tunggu konfirmasi admin/);
  await sendFollowup('await_payment');
  await customer.request('/api/v1/orders/'+accepted.orderId+'/checkout',{body:{}});
  const payment = (await order()).payment;
  await admin.request('/api/v1/payments/'+payment.id+'/check',{body:{action:'confirm'}});
  assert.match((await draft('paid')).text,/simulasi telah ditandai lunas/);
  assert.equal(await draft('await_payment'),undefined);
  await sendFollowup('paid');
  assert.match((await draft('handover')).text,/Jadwal pengiriman: DD\/MM\/YYYY HH:mm WIB/);
  await sendFollowup('handover');
  await transition('ship','Kurir uji dan catatan privat');
  assert.match((await draft('handover')).text,/Pengiriman sudah tercatat/);
  await sendFollowup('handover');
  await transition('complete');
  assert.match((await draft('handover')).text,/Serah terima sudah dicatat selesai/);
  const finishedNotice = await sendFollowup('handover');
  await callback('message.received',{...reply,id:'reply-complete',timestamp:Math.floor(Date.now()/1000),body:requestId.slice(0,8)+' terima kasih'});
  await processDispatchInbox(pool);
  const completedPanel = await readPanel();
  assert.equal(completedPanel.replies.find(item=>item.provider_message_id==='reply-complete').dispatch_id,finishedNotice);
  assert.equal(completedPanel.history.find(job=>job.id===requested).purpose,'quote_request');
  assert.match(await admin.request(customerPath,{raw:true}),/Tindak lanjut WhatsApp mitra/);
  assert.doesNotMatch(await customer.request(customerPath,{raw:true}),/Tindak lanjut WhatsApp mitra|terima kasih/);

  const retryRequest = await newRequest();
  const retry = await approve(retryRequest,await preview(retryRequest,'partner'));
  await processDispatch(pool,settings,{...sender,ready:async()=>({outcome:'retry',reason:'SESSION_OFFLINE'})});
  let job = (await admin.request(path(retryRequest))).history[0];
  assert.equal(job.state,'RETRY_WAIT');
  assert.equal(job.attempts,1);
  await pool.query('UPDATE whatsapp_dispatches SET next_attempt_at=now() WHERE id=$1',[retry.id]);
  await processDispatch(pool,settings,{...sender,send:async intent=>{
    assert.equal(intent.id,retry.id);
    assert.equal(intent.rendered_text,job.rendered_text);
    return {outcome:'review',reason:'GATEWAY_OUTCOME_UNKNOWN'};
  }});
  job = (await admin.request(path(retryRequest))).history[0];
  assert.equal(job.state,'NEEDS_REVIEW');
  await admin.request(path(retryRequest)+'/'+retry.id+'/review',{body:{revision:job.approved_revision+1,disposition:'unsent',reason:'Verified absence in the fixture chat'}});
  assert.equal((await admin.request(path(retryRequest))).history[0].state,'CANCELLED');

  const recoveryRequest = await newRequest();
  const recovery = await approve(recoveryRequest,await preview(recoveryRequest,'group'));
  const staleLease = randomUUID();
  await pool.query(`UPDATE whatsapp_dispatches SET state='SENDING',attempts=1,lease_token=$2,lease_until=now()-interval '1 second' WHERE id=$1`,[recovery.id,staleLease]);
  const staleJob = (await admin.request(path(recoveryRequest))).history[0];
  await processDispatch(pool,settings,sender);
  assert.equal((await admin.request(path(recoveryRequest))).history[0].attempts,1);
  assert.equal(await finishDispatch(pool,staleJob,{outcome:'failed'}),undefined);
  await receive('group-only-availability',`${recoveryRequest.slice(0,8)} tersedia`,groupChat);
  await updateDispatch(pool,manager,recoveryRequest,{revision:staleJob.approved_revision+1,state:'AVAILABLE'},settings);
  const groupOnly = await dispatchPanel(pool,manager,recoveryRequest,settings);
  assert.equal(groupOnly.replies.length,1);
  assert.equal(groupOnly.followups.some(item=>item.purpose==='group_taken'),false);
  assert.equal(groupOnly.history.some(item=>item.purpose==='group_taken'),false);
  const uncertainRequest = await newRequest();
  const uncertain = await approve(uncertainRequest,await preview(uncertainRequest,'group'));
  await pool.query(`UPDATE whatsapp_dispatches SET state='SENDING',attempt_started_at=now(),lease_until=now()-interval '1 second' WHERE id=$1`,[uncertain.id]);
  assert.equal(await processDispatch(pool,settings,sender),false);
  assert.equal((await admin.request(path(uncertainRequest))).history[0].state,'NEEDS_REVIEW');

  const revokedRequest = await newRequest();
  await approve(revokedRequest,await preview(revokedRequest,'partner'));
  await admin.request('/api/v1/management/whatsapp/pause',{body:{action:'pause',reason:'Pause synthetic approvals'}});
  assert.equal(await processDispatch(pool,settings,sender),false);
  assert.match((await preview(revokedRequest,'group')).reason,/dijeda/);
  await admin.request('/api/v1/management/whatsapp/group-permission',{body:{...approval,version:1}});
  const staleMembershipPage = await partnerPage();
  assert.match(staleMembershipPage,consentChecked);
  assert.doesNotMatch(staleMembershipPage,groupChecked);
  await admin.request(permission,{body:{action:'revoke',version:1,evidence:'Synthetic withdrawal'}});
  const revokedPage = await partnerPage();
  assert.doesNotMatch(revokedPage,consentChecked);
  assert.doesNotMatch(revokedPage,groupChecked);
  await admin.request('/api/v1/management/whatsapp/pause',{body:{action:'resume',reason:'Resume synthetic approvals'}});
  await processDispatch(pool,settings,{...sender,send:async()=>assert.fail('Revoked destination cannot be sent')});
  assert.equal((await admin.request(path(revokedRequest))).history[0].state,'CANCELLED');
});

test('verified WhatsApp replies advance only eligible order stages and update the customer view', async t => {
  const {pool} = await isolatedDatabase(t);
  await migrate(pool);
  const password = randomBytes(20).toString('hex');
  await seed(pool,password);
  const secret = randomBytes(32).toString('hex');
  const groupChat = '120363000000000002@g.us';
  const phone = '6281200000002';
  const directChat = phone+'@c.us';
  const settings = dispatchSettings({MERAJUT_ENV:'test',DISPATCH_WHATSAPP_MODE:'mock',
    OPENWA_GROUP_CHAT_ID:groupChat,OPENWA_WEBHOOK_SECRET:secret});
  const base = await serve(t,pool,{dispatch:settings});
  const [admin,customer,other,tailor] = [browserClient(base),browserClient(base),browserClient(base),browserClient(base)];
  for (const [client,email] of [[admin,seedEmails.operator],[customer,seedEmails.customer],
    [other,seedEmails.otherCustomer],[tailor,seedEmails.provider]]) {
    await client.request('/api/v1/session');
    await client.request('/api/v1/session',{body:{email,password}});
  }
  const {rows:[service]} = await pool.query(`SELECT s.id,s.business_id FROM services s
    JOIN businesses b ON b.id=s.business_id WHERE b.slug='jahit-rina' ORDER BY s.name LIMIT 1`);
  await pool.query('UPDATE businesses SET whatsapp=$2 WHERE id=$1',[service.business_id,phone]);
  const permission = {action:'grant',version:0,evidence:'Synthetic consent fixture',confirmed:'yes'};
  await admin.request('/api/v1/management/whatsapp/group-permission',{body:permission});
  await admin.request('/api/v1/management/partners/'+service.business_id+'/whatsapp-permission',{body:{...permission,groupMember:'yes'}});
  const inquiry = await customer.request('/api/v1/inquiries',{status:201,body:{
    key:randomUUID(),serviceId:service.id,description:'Permak pakaian untuk pengujian.',requestedHandover:'delivery'
  }});
  const path = '/api/v1/management/inquiries/'+inquiry.id;
  const versionPath = '/api/v1/inquiries/'+inquiry.id+'/order-version';
  const panel = () => admin.request(path+'/whatsapp-dispatches');
  for (const channel of ['group','partner']) {
    const preview = (await panel()).previews.find(item=>item.channel===channel);
    await admin.request(path+'/whatsapp-dispatches',{status:202,body:preview});
    assert.equal(await processDispatch(pool,settings,mockDispatchGateway()),true);
  }
  const revision = (await panel()).previews[0].revision;
  await admin.request(path+'/dispatch',{body:{revision,state:'AVAILABLE'}});
  const quote = await admin.request(path+'/quotes',{status:201,body:{revision:revision+1,amount:50000,
    eta:'2099-12-11',validHours:48,handover:'delivery',fittingAt:'2099-12-10T10:00',fittingPlace:'Studio uji',
    terms:'Pakaian dikirim setelah proses selesai.'}});
  const {orderId} = await customer.request('/api/v1/quotes/'+quote.id+'/decisions',{body:{version:quote.version,decision:'ACCEPTED'}});
  const customerPath = '/requests/'+inquiry.id;
  const detail = () => customer.request('/api/v1/inquiries/'+inquiry.id);
  const reference = inquiry.id.slice(0,8).toUpperCase();
  const initial = await customer.request(versionPath);
  await other.request(versionPath,{status:404});
  await tailor.request(versionPath,{status:403});
  assert.ok((await customer.request(customerPath,{raw:true})).includes(`data-order-version="${initial.version}"`));

  const timestamp = Math.floor(Date.now()/1000)+10;
  async function reply(message, {id=randomUUID(),chatId=directChat,at=timestamp,handled=true} = {}) {
    const body=Buffer.from(JSON.stringify({event:'message.received',sessionId:settings.sessionId,
      timestamp:new Date().toISOString(),idempotencyKey:randomUUID(),data:{id,chatId,from:directChat,author:directChat,
        type:'text',fromMe:false,timestamp:at,body:reference+'\n'+message}}));
    await admin.request('/webhooks/openwa',{body,status:204,raw:true,headers:{
      'x-openwa-signature':'sha256='+createHmac('sha256',secret).update(body).digest('hex')}});
    assert.equal(await processDispatchInbox(pool,{settings}),handled);
  }
  await reply('Sudah mulai.',{chatId:groupChat});
  await reply('Belum sudah mulai.');
  assert.deepEqual(await customer.request(versionPath),initial);
  await reply('Siap mulai: 01/12/2099');
  assert.equal((await detail()).order.status,'CONFIRMED');
  assert.match(await customer.request(customerPath,{raw:true}),/Rencana mulai dari mitra[\s\S]*1 Des 2099/);
  const startId = randomUUID();
  await reply('Sudah mulai.',{id:startId});
  await reply('Sudah mulai.',{id:startId,handled:false});
  assert.equal((await detail()).order.status,'IN_PROGRESS');
  const unread = '/api/v1/notifications/unread';
  const inbox = '/akun/notifikasi';
  assert.equal((await other.request(unread)).count, 0);
  assert.equal((await customer.request(unread)).count, 4);
  assert.match(await customer.request(inbox,{raw:true}), /Pesanan mulai dikerjakan/);
  await customer.request('/api/v1/notifications/read',{body:{}});
  assert.equal((await customer.request(unread)).count, 0);
  await reply('Tidak bisa lanjut.',{at:timestamp-1});
  assert.equal((await detail()).order.tailor_blocked,false);
  await reply('Progres: jahit\nPerkiraan selesai: 12/12/2099');
  assert.match(await customer.request(customerPath,{raw:true}),/Penjahitan · Perkiraan terbaru dari mitra 12 Des 2099/);
  await reply('Tidak bisa lanjut.\nCatatan: INFORMASI-PRIBADI-MITRA');
  await reply('Jahitan sudah siap.');
  let current = await detail();
  assert.equal(current.order.status,'IN_PROGRESS');
  assert.equal(current.order.tailor_blocked,true);
  const blockedPage = await customer.request(customerPath,{raw:true});
  assert.match(blockedPage,/Pesanan tertunda/);
  assert.doesNotMatch(blockedPage,/INFORMASI-PRIBADI-MITRA/);
  const alerts = await customer.request(inbox,{raw:true});
  assert.match(alerts,/Mitra melaporkan kendala/);
  assert.doesNotMatch(alerts,/INFORMASI-PRIBADI-MITRA/);
  assert.match(await admin.request('/pengelola?filter=follow-up',{raw:true}),/Tindak lanjuti kendala mitra/);
  await admin.request('/api/v1/management/orders/'+orderId+'/transitions',{
    body:{action:'resume',revision:current.order.revision}
  });
  await reply('Usulan fitting: 09/12/2099 11:30 WIB');
  assert.equal((await detail()).order.fitting_state,'PROPOSED');
  await reply('Fitting selesai.');
  await reply('Jahitan sudah siap.');
  current = await detail();
  assert.equal(current.order.fitting_state,'PROPOSED');
  assert.equal(current.order.status,'IN_PROGRESS');
  await customer.request('/api/v1/orders/'+orderId+'/fitting',{body:{action:'confirm',revision:current.order.revision}});
  await reply('Fitting selesai.');
  assert.equal((await detail()).order.fitting_state,'DONE');
  await reply('Jahitan sudah siap.');
  assert.equal((await detail()).order.status,'READY');
  await reply('Paket sudah dikirim.');
  assert.equal((await detail()).order.shipped_at,null);
  await customer.request('/api/v1/orders/'+orderId+'/checkout',{body:{}});
  await admin.request('/api/v1/payments/'+(await detail()).order.payment.id+'/check',{body:{action:'confirm'}});
  await reply('Pelanggan sudah menerima pesanan.');
  assert.equal((await detail()).order.status,'READY');
  await reply('Paket sudah dikirim.');
  assert.ok((await detail()).order.shipped_at);
  await reply('Pelanggan sudah menerima pesanan.');
  current = await detail();
  assert.equal(current.order.status,'COMPLETED');
  assert.match(await customer.request(inbox,{raw:true}), /Pesanan selesai/);
  assert.equal(current.events.filter(item=>item.kind==='ORDER_UPDATED' && item.new_status==='IN_PROGRESS').length,1);
  assert.notEqual((await customer.request(versionPath)).version,initial.version);
  assert.ok((await panel()).replies.some(item=>item.correlation==='ORDER_UPDATE_REVIEW_REQUIRED'));
});

test('OpenWA adapter uses the scoped session, idempotency header, and conservative outcomes', async t => {
  const recorded = [];
  const sessionId = randomUUID();
  const intent = {id:randomUUID(),recipient:'6281200000001@c.us',rendered_text:'Synthetic dispatch'};
  let response = [201,{messageId:'A1B2'}];
  const server = createServer(async (req,res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    recorded.push({path:req.url,headers:req.headers,body});
    const [status,data] = req.method==='GET' ? [200,{status:'ready'}] : response;
    res.writeHead(status,{'Content-Type':'application/json'}).end(JSON.stringify(data));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => new Promise(resolve=>server.close(resolve)));
  const gateway = openwaGateway({sessionId,baseUrl:'http://127.0.0.1:'+server.address().port,apiKey:'fixture'});
  assert.equal((await gateway.ready()).outcome,'ready');
  assert.deepEqual(await gateway.send(intent),{outcome:'sent',messageId:'A1B2'});
  assert.equal(recorded[1].path,'/api/sessions/'+sessionId+'/messages/send-text');
  assert.equal(recorded[1].headers['idempotency-key'],intent.id);
  assert.equal(recorded[1].headers['x-api-key'],'fixture');
  assert.deepEqual(JSON.parse(recorded[1].body),{chatId:intent.recipient,text:intent.rendered_text});
  response=[429,{code:'SEND_PACING_LIMITED',retryAfterSeconds:60}];
  assert.deepEqual(await gateway.send(intent),{outcome:'retry',reason:'SEND_PACING_LIMITED',retryAfter:60});
  response=[409,{code:'IDEMPOTENCY_KEY_IN_PROGRESS'}];
  assert.equal((await gateway.send(intent)).outcome,'review');
  response=[201,{}];
  assert.equal((await gateway.send(intent)).outcome,'review');
});
