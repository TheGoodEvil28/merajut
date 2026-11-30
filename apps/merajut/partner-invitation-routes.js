import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { digest } from './identity.js';
import { id, parse, phone } from './validation.js';
import { AppError } from './errors.js';
import { acceptDemoInvitation, activeDemoPairing, cancelDemoInvitation, claimDemoPairing, closePartnerDemo, createDemoPairing, demoContact,
  demoContactForAdmin, demoContactsForAdmin, demoGroup, demoInvitationStatus, publicDemoActivity, queueDemoInvitation,
  saveDemoContact, startPartnerDemo } from './partner-demo.js';
import { beginPilotProof, confirmPilotProof, pilotEnrollment, pilotEnrollmentsForAdmin, pilotInvitationStatus,
  reviewPilotEnrollment, withdrawPilot } from './partner-pilot.js';
import { requireDispatchManager } from './whatsapp-dispatch.js';

const demoPath = '/mitra/demo';
const demoAdmin = '/pengelola/mitra/kontak-uji';
const pilotPath = '/mitra/pilot';
const pilotAdmin = '/pengelola/mitra/pilot';
const demoCookie = 'merajut_partner_demo';
const pairingCookie = 'merajut_demo_pairing';
const pilotProofCookie = 'merajut_pilot_proof';
const nameField = z.string().trim().min(2).max(80);
const enrollmentInput = z.object({ name:nameField, phone, consent:z.literal('yes') });
const reviewInput = z.object({ action:z.enum(['approve','joined']), revision:z.coerce.number().int().min(1).max(2147483647),
  businessId:z.union([id,z.literal('')]).optional() });

export function partnerDemoRouter(pool, { operator, cookie, commonCookie, publicOrigin, finish }) {
  const router = Router();
  const participantToken = req => cookie(req, demoCookie);
  const setParticipant = (res, secret) => res.cookie(demoCookie, secret, { ...commonCookie, path:demoPath, maxAge:86400_000 });
  const demoLimit = rateLimit({ windowMs:15*60_000,limit:30 });
  const adminLimit = rateLimit({ windowMs:15*60_000,limit:60,keyGenerator:req => req.actor.id });
  const adminPage = (req, res, contact, pairing = null) => res.render('partner-demo-contact', {
    title:'Undang ke grup uji', contact, pairing, group:demoGroup, status:demoInvitationStatus(contact),
    duplicate:req.query.existing === '1', active:contact.expires_at > new Date() && !contact.cancelled_at
  });

  router.get(demoPath, async (req,res) => {
    const contact = await demoContact(pool,participantToken(req));
    res.render('partner-demo', {title:'Coba sebagai penjahit',group:demoGroup,contact,status:contact && demoInvitationStatus(contact)});
  });
  router.post(demoPath + '/mulai',demoLimit,async (req,res) => {
    setParticipant(res,await startPartnerDemo(pool,participantToken(req)));
    finish(req,res,{started:true},demoPath,201);
  });
  router.get(demoPath + '/tautkan',(req,res) => res.render('partner-demo-pair',{title:'Buka undangan simulasi'}));
  router.post(demoPath + '/tautkan',demoLimit,async (req,res) => {
    setParticipant(res,await claimDemoPairing(pool,req.body?.code));
    finish(req,res,{paired:true},demoPath);
  });
  router.post(demoPath + '/terima',demoLimit,async (req,res) => {
    await acceptDemoInvitation(pool,participantToken(req));
    finish(req,res,{accepted:true},demoPath);
  });
  router.post(demoPath + '/keluar',demoLimit,async (req,res) => {
    await closePartnerDemo(pool,participantToken(req));
    res.clearCookie(demoCookie,{ ...commonCookie,path:demoPath });
    finish(req,res,{closed:true},demoPath);
  });

  router.use(demoAdmin,operator,(req,res,next) => {
    requireDispatchManager(req.actor);
    next();
  });
  router.get(demoAdmin,async (req,res) => {
    const [contacts,activity] = await Promise.all([demoContactsForAdmin(pool,req.actor),publicDemoActivity(pool)]);
    res.render('partner-demo-contacts',{title:'Kontak uji',contacts,activity,statusFor:demoInvitationStatus});
  });
  router.post(demoAdmin,adminLimit,async (req,res) => {
    const contact = await saveDemoContact(pool,req.actor,{name:parse(nameField,req.body?.name)});
    finish(req,res,contact,demoAdmin+'/'+contact.id+(contact.existing ? '?existing=1' : ''),contact.existing ? 200 : 201);
  });
  router.post(demoAdmin + '/profil/:businessId',adminLimit,async (req,res) => {
    const contact = await saveDemoContact(pool,req.actor,{businessId:parse(id,req.params.businessId)});
    finish(req,res,contact,demoAdmin+'/'+contact.id,contact.existing ? 200 : 201);
  });
  router.get(demoAdmin + '/:id',async (req,res) => {
    const contact = await demoContactForAdmin(pool,req.actor,parse(id,req.params.id));
    const secret = cookie(req,pairingCookie);
    if (secret) res.clearCookie(pairingCookie,{ ...commonCookie,path:demoAdmin+'/'+contact.id });
    const pairing = await activeDemoPairing(pool,req.actor,contact.id,secret) ? publicOrigin + demoPath + '/tautkan#' + secret : null;
    adminPage(req,res,contact,pairing);
  });
  router.post(demoAdmin + '/:id/tautan',adminLimit,async (req,res) => {
    const contactId = parse(id,req.params.id);
    await demoContactForAdmin(pool,req.actor,contactId);
    const code = await createDemoPairing(pool,req.actor,contactId);
    if (req.is('application/json')) return res.json({ url:publicOrigin + demoPath + '/tautkan#' + code });
    const path = demoAdmin + '/' + contactId;
    res.cookie(pairingCookie,code,{ ...commonCookie,path,maxAge:60_000 });
    res.redirect(303,path);
  });
  for (const [action,apply] of [['kirim',queueDemoInvitation],['batalkan',cancelDemoInvitation]]) {
    router.post(demoAdmin + '/:id/' + action,adminLimit,async (req,res) => {
      const contactId = parse(id,req.params.id);
      await demoContactForAdmin(pool,req.actor,contactId);
      await apply(pool,req.actor,contactId);
      finish(req,res,{id:contactId},demoAdmin+'/'+contactId);
    });
  }
  return router;
}

export function partnerPilotRouter(pool, settings, { participant, operator, finish, sessionValue, cookie, commonCookie }) {
  const router = Router();
  const limitProof = rateLimit({windowMs:15*60_000,limit:12,keyGenerator:req => req.actor.id});
  const limitReview = rateLimit({windowMs:15*60_000,limit:60,keyGenerator:req => req.actor.id});
  const render = (res, enrollment = null, code = null) => res.render('partner-pilot', {
    title:'Daftar pilot penjahit', enrollment, status:enrollment && pilotInvitationStatus(enrollment,settings),
    proofLink:code && 'https://wa.me/' + settings.number + '?text=' + encodeURIComponent('MERAJUT PILOT ' + code),
    code, group:settings.groupLabel
  });

  router.get(pilotPath,(req,res,next) => req.actor ? participant(req,res,next) : render(res), async (req,res) => {
    const enrollment = await pilotEnrollment(pool,settings,req.actor);
    const currentProof = enrollment?.proof_session_digest === digest(sessionValue(req));
    const secret = cookie(req,pilotProofCookie);
    if (secret) res.clearCookie(pilotProofCookie,{ ...commonCookie,path:pilotPath });
    const showCode = currentProof && enrollment.proof_expires_at > new Date() && !enrollment.proof_received_at
      && /^[a-f0-9]{24}$/.test(secret ?? '') && digest(secret) === enrollment.code_digest;
    render(res,enrollment && { ...enrollment,proof_received_at:currentProof ? enrollment.proof_received_at : null },showCode ? secret : null);
  });
  router.post(pilotPath,participant,limitProof,async (req,res) => {
    const code = await beginPilotProof(pool,settings,req.actor,digest(sessionValue(req)),parse(enrollmentInput,req.body));
    if (req.is('application/json')) return res.status(201).json({ code });
    res.cookie(pilotProofCookie,code,{ ...commonCookie,path:pilotPath,maxAge:60_000 });
    res.redirect(303,pilotPath);
  });
  router.post(pilotPath+'/konfirmasi',participant,limitProof,async (req,res) => {
    await confirmPilotProof(pool,settings,req.actor,digest(sessionValue(req)));
    finish(req,res,{verified:true},pilotPath);
  });
  router.post(pilotPath+'/cabut',participant,limitProof,async (req,res) => {
    await withdrawPilot(pool,settings,req.actor);
    finish(req,res,{withdrawn:true},pilotPath);
  });
  router.get(pilotPath+'/undangan',participant,async (req,res) => {
    const enrollment = await pilotEnrollment(pool,settings,req.actor);
    if (!enrollment?.verified_at || enrollment.withdrawn_at || enrollment.approved_group_digest !== settings.groupDigest) {
      throw new AppError(404,'NOT_FOUND','Undangan belum tersedia.');
    }
    res.set('Referrer-Policy','no-referrer').redirect(settings.groupLink);
  });

  router.use(pilotAdmin,operator,(req,res,next) => {
    requireDispatchManager(req.actor);
    next();
  });
  router.get(pilotAdmin,async (req,res) => {
    const filter = typeof req.query.q === 'string' ? req.query.q.trim().slice(0,80) : '';
    res.render('partner-pilot-admin',{ title:'Pendaftaran pilot', group:settings.groupLabel,filter,
      enrollments:await pilotEnrollmentsForAdmin(pool,settings,filter), statusFor:row => pilotInvitationStatus(row,settings),
      groupDigest:settings.groupDigest });
  });
  router.post(pilotAdmin+'/:id',limitReview,async (req,res) => {
    const input = parse(reviewInput,req.body);
    await reviewPilotEnrollment(pool,settings,req.actor,parse(id,req.params.id),input);
    finish(req,res,{saved:true},pilotAdmin);
  });
  return router;
}
