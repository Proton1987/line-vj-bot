'use strict';

const { parseDuration, formatDuration } = require('./parseTime');
const { resolveRates, calculatePrice } = require('./pricing');
const { newOrderId, nowTH } = require('./store');
const flex = require('./flex');
const slip = require('./slip');

const OPEN_STATUSES = ['pending', 'slip_received', 'rejected'];
const BROADCAST_MAX_CHARS = 4500; // LINE จำกัดข้อความละ 5000 ตัวอักษร
const BROADCAST_TTL_MS = 10 * 60 * 1000; // ข้อความรอยืนยันหมดอายุใน 10 นาที
const MULTICAST_CHUNK = 500; // LINE multicast รับได้สูงสุด 500 userId ต่อครั้ง
const MUSIC_QUERY_MAX_CHARS = 50; // ตัดคำค้นก่อนใส่ลิงก์ ปุ่ม Flex รับ URI ได้ไม่เกิน 1000 ตัวอักษร
const MUSIC_URI_MAX_CHARS = 900; // เผื่อพื้นที่ไว้ให้ liff.line.me/{id}?q=
const MUSIC_TRIGGER_RE = /^(ขอเพลง|เปิดเพลง|เล่นเพลง|yt(?=\s|$))\s*/i; // yt ต้องเป็นคำเดี่ยว ไม่ชน "ytabc"

// ตัดคำค้นตามจำนวนอักขระจริง (ไม่หั่นกลาง surrogate pair) แล้วลดลงจนลิงก์ไม่เกินลิมิตของ LINE
function buildMusicUrl(liffId, rawQuery) {
  const base = `https://liff.line.me/${liffId}`;
  let chars = Array.from(rawQuery.replace(/\s+/g, ' ').trim()).slice(0, MUSIC_QUERY_MAX_CHARS);
  while (chars.length > 0) {
    const url = `${base}?q=${encodeURIComponent(chars.join(''))}`;
    if (url.length <= MUSIC_URI_MAX_CHARS) return { url, query: chars.join('') };
    chars = chars.slice(0, Math.max(0, chars.length - 5));
  }
  return { url: base, query: '' };
}

function createHandlers({ client, store, cfg, qr, slipImages, logger = console }) {
  const seenEvents = new Map(); // webhookEventId -> เวลา
  const rateState = new Map(); // userId -> { times: [], warned }
  const throttles = new Map(); // key -> เวลา
  const recentOrders = new Map(); // `${userId}:${minutes}` -> { orderId, ts }
  const pendingBroadcasts = new Map(); // adminUserId -> { id, message, ts }

  const isAdmin = (userId) => cfg.adminUserIds.includes(userId);

  // ล้างหน่วยความจำเป็นระยะ
  const cleaner = setInterval(() => {
    const now = Date.now();
    for (const [k, t] of seenEvents) if (now - t > 10 * 60 * 1000) seenEvents.delete(k);
    for (const [k, t] of throttles) if (now - t > 60 * 60 * 1000) throttles.delete(k);
    for (const [k, v] of recentOrders) if (now - v.ts > 5 * 60 * 1000) recentOrders.delete(k);
    for (const [k, v] of pendingBroadcasts) if (now - v.ts > BROADCAST_TTL_MS) pendingBroadcasts.delete(k);
    for (const [k, v] of rateState) if (!v.times.some((t) => now - t < 60 * 1000)) rateState.delete(k);
  }, 5 * 60 * 1000);
  if (cleaner.unref) cleaner.unref();

  /* ---------- utilities ---------- */
  function throttled(key, ms) {
    const now = Date.now();
    if (now - (throttles.get(key) || 0) < ms) return true;
    throttles.set(key, now);
    return false;
  }

  // 'ok' | 'warn' | 'drop'
  function checkRate(userId) {
    const now = Date.now();
    const st = rateState.get(userId) || { times: [], warned: false };
    st.times = st.times.filter((t) => now - t < 60 * 1000);
    st.times.push(now);
    if (st.times.length <= cfg.rateLimitPerMin) {
      st.warned = false;
      rateState.set(userId, st);
      return 'ok';
    }
    rateState.set(userId, st);
    if (!st.warned) {
      st.warned = true;
      return 'warn';
    }
    return 'drop';
  }

  async function getProfileSafe(userId) {
    try {
      return await client.getProfile(userId);
    } catch (_) {
      return null;
    }
  }

  async function ensureCustomer(userId) {
    let c = store.getCustomer(userId);
    if (!c) {
      const profile = await getProfileSafe(userId);
      c = await store.upsertCustomer({ userId, displayName: profile?.displayName || '', status: 'pending' });
    }
    return c;
  }

  async function push(to, messages) {
    try {
      await client.pushMessage({ to, messages: Array.isArray(messages) ? messages : [messages] });
      return true;
    } catch (err) {
      logger.error(`[push] ส่งถึง ${to.slice(0, 6)}… ไม่สำเร็จ:`, err?.message || err);
      return false;
    }
  }

  async function notifyAdmins(messages) {
    if (cfg.adminUserIds.length === 0) {
      logger.warn('[admin] ไม่มี ADMIN_USER_IDS จึงไม่ได้แจ้งเตือนแอดมิน');
      return;
    }
    await Promise.all(cfg.adminUserIds.map((id) => push(id, messages)));
  }

  function makeCtx(event) {
    const ctx = {
      event,
      userId: event.source?.userId,
      isUser: event.source?.type === 'user',
      replied: false,
      async reply(messages) {
        if (!event.replyToken) return;
        ctx.replied = true;
        await client.replyMessage({
          replyToken: event.replyToken,
          messages: Array.isArray(messages) ? messages : [messages],
        });
      },
    };
    return ctx;
  }

  // ต้องได้รับอนุมัติก่อนถึงออก QR ได้ (ถ้าเปิด REQUIRE_APPROVAL)
  async function ensureAllowed(ctx) {
    const customer = await ensureCustomer(ctx.userId);
    if (!cfg.requireApproval || isAdmin(ctx.userId) || customer.status === 'approved') return customer;
    if (customer.status === 'revoked') {
      await ctx.reply(flex.notRegistered(cfg.adminUrl));
      return null;
    }
    await ctx.reply(flex.notRegistered(cfg.adminUrl));
    if (!throttled(`reg:${ctx.userId}`, 10 * 60 * 1000)) {
      await notifyAdmins(flex.adminNewCustomer(customer, 'ลูกค้าขอใช้งาน'));
    }
    return null;
  }

  /* ---------- flow หลัก ---------- */
  async function presentConfirm(ctx, minutes) {
    const customer = await ensureAllowed(ctx);
    if (!customer) return;
    const pricing = calculatePrice(minutes, resolveRates(customer, cfg.rates), cfg.minCharge);
    await ctx.reply(flex.confirmCard({ minutes, pricing, adminUrl: cfg.adminUrl }));
  }

  async function confirmOrder(ctx, minutes) {
    if (!Number.isInteger(minutes) || minutes <= 0 || minutes > cfg.maxMinutes) {
      return ctx.reply(flex.invalidTime(cfg.adminUrl));
    }
    const customer = await ensureAllowed(ctx);
    if (!customer) return;

    const pricing = calculatePrice(minutes, resolveRates(customer, cfg.rates), cfg.minCharge);

    // กดยืนยันซ้ำภายใน 2 นาที -> ใช้ออเดอร์เดิม
    const key = `${ctx.userId}:${minutes}`;
    const recent = recentOrders.get(key);
    let order = recent && Date.now() - recent.ts < 2 * 60 * 1000 ? store.getOrder(recent.orderId) : null;
    let isNewOrder = false;
    if (!order || order.status !== 'pending' || order.amount !== pricing.amount) {
      isNewOrder = true;
      order = await store.addOrder({
        orderId: newOrderId(),
        userId: ctx.userId,
        displayName: customer.displayName || '',
        thliveId: customer.thliveId || '',
        minutes,
        amount: pricing.amount,
        status: 'pending',
      });
      recentOrders.set(key, { orderId: order.orderId, ts: Date.now() });
    }

    let qrUrl;
    try {
      ({ url: qrUrl } = await qr.prepareImageUrl(order.amount));
    } catch (err) {
      logger.error('[order] สร้าง QR ไม่ได้:', err.message);
      await store.updateOrder(order.orderId, { note: 'สร้าง QR ไม่สำเร็จ' });
      await ctx.reply(flex.qrFailed(cfg.adminUrl));
      await notifyAdmins({
        type: 'text',
        text: `⚠ สร้าง QR ไม่สำเร็จ\nลูกค้า: ${customer.displayName || ctx.userId}\nออเดอร์ ${order.orderId} ยอด ${flex.fmtBaht(order.amount)} บาท\nสาเหตุ: ${err.message}`,
      });
      return;
    }

    await ctx.reply([flex.paymentCard({ order, pricing, adminUrl: cfg.adminUrl }), flex.qrImage(qrUrl)]);

    // แจ้งแอดมินว่ามีลูกค้าสั่งเวลาใหม่ (ส่งหลังตอบลูกค้าแล้ว จะได้ไม่หน่วงการส่ง QR)
    if (isNewOrder) {
      const who = customer.displayName || ctx.userId;
      const th = customer.thliveId ? ` (THLive: ${customer.thliveId})` : '';
      await notifyAdmins({
        type: 'text',
        text: `🕐 ลูกค้าสั่งเวลาใหม่\nลูกค้า: ${who}${th}\nเวลา: ${formatDuration(minutes)} | ยอด: ${flex.fmtBaht(order.amount)} บาท\nออเดอร์: ${order.orderId}`,
      });
    }
  }

  // ข้อความอธิบายเหตุที่ SlipOK ปฏิเสธสลิป (แสดงให้แอดมินเท่านั้น)
  function slipRejectReason(r) {
    switch (Number(r.code)) {
      case 1012: return 'สลิปซ้ำ (เคยถูกใช้แล้ว)';
      case 1013: return 'ยอดในสลิปไม่ตรงกับออเดอร์';
      case 1014: return 'บัญชีผู้รับไม่ตรงกับที่ผูกไว้ใน SlipOK';
      default: return `SlipOK: ${r.message || 'ไม่ทราบสาเหตุ'}${r.code ? ` (${r.code})` : ''}`;
    }
  }

  // ตรวจสลิปอัตโนมัติ คืน { paid: true } เมื่อยืนยันชำระให้แล้ว
  // หรือ { paid: false, reason } เมื่อต้องให้แอดมินตรวจเอง (reason ว่าง = ไม่ได้เปิดระบบนี้)
  // image = Buffer รูปที่ดึงจาก LINE มาแล้วใน onSlip (ดึงครั้งเดียวใช้ร่วมกัน)
  async function tryAutoVerify(ctx, order, image) {
    if (!slip.isConfigured(cfg)) return { paid: false };
    if (!image) return { paid: false, reason: 'ดึงรูปสลิปจาก LINE ไม่ได้' };

    let result;
    try {
      const qrData = await slip.decodeQrFromBuffer(image);
      if (!qrData) return { paid: false, reason: 'อ่าน QR บนรูปไม่ได้ (อาจไม่ใช่สลิป หรือรูปไม่ชัด)' };
      result = await slip.verifySlip(qrData, cfg, { amount: order.amount });
    } catch (err) {
      logger.error('[slip] ตรวจสลิปไม่สำเร็จ:', err?.message || err);
      return { paid: false, reason: `ระบบตรวจสลิปขัดข้อง (${err?.message || 'unknown'})` };
    }

    if (!result.ok) return { paid: false, reason: slipRejectReason(result) };

    const paidAmount = Number(result.data?.amount);
    if (!Number.isFinite(paidAmount) || Math.abs(paidAmount - Number(order.amount)) > 0.009) {
      return { paid: false, reason: `ยอดในสลิป ${result.data?.amount ?? '?'} ไม่ตรงกับออเดอร์ ${order.amount}` };
    }

    // สลิปผ่านแล้ว: ตั้งแต่จุดนี้ห้ามย้อนกลับไปสถานะ slip_received
    const ref = result.data?.transRef || '';
    const at = nowTH();
    const updated = await store.updateOrder(order.orderId, {
      status: 'paid',
      slipAt: at,
      paidAt: at,
      note: [order.note, `ตรวจสลิปอัตโนมัติ (SlipOK) ref ${ref}`].filter(Boolean).join(' | '),
    });
    try {
      await ctx.reply(flex.paidNotice(updated));
    } catch (err) {
      logger.error('[slip] reply แจ้งลูกค้าไม่สำเร็จ ลองส่งด้วย push:', err?.message || err);
      await push(order.userId, flex.paidNotice(updated));
    }
    await notifyAdmins({
      type: 'text',
      text: `✅ ตรวจสลิปอัตโนมัติผ่าน\n${order.displayName || order.userId.slice(0, 8)} | ${flex.fmtBaht(order.amount)} บาท\nออเดอร์: ${order.orderId}\nref: ${ref}`,
    });
    return { paid: true };
  }

  async function onSlip(ctx) {
    const customer = await ensureCustomer(ctx.userId);
    const order = store.latestOrderForUser(ctx.userId, OPEN_STATUSES);

    // ดึงรูปจาก LINE ครั้งเดียว ใช้ทั้งตรวจ SlipOK และส่งให้แอดมิน
    let image = null;
    try {
      image = await slip.downloadLineImage(ctx.event.message.id, cfg.line.channelAccessToken);
    } catch (err) {
      logger.error('[slip] ดึงรูปจาก LINE ไม่สำเร็จ:', err?.message || err);
    }

    if (order) {
      const auto = await tryAutoVerify(ctx, order, image);
      if (auto.paid) return;

      await store.updateOrder(order.orderId, { status: 'slip_received', slipAt: nowTH() });
      await ctx.reply(flex.slipReceived(order));
      if (!throttled(`slip:${ctx.userId}`, 60 * 1000)) {
        const messages = [flex.adminSlip({ order, customer })];
        const imgMsg = await slipImages.save(image);
        if (imgMsg) messages.unshift(imgMsg);
        if (auto.reason) {
          messages.unshift({
            type: 'text',
            text: `⚠ ตรวจสลิปอัตโนมัติไม่ผ่าน: ${auto.reason}\nออเดอร์: ${order.orderId} (กรุณาตรวจเอง)`,
          });
        }
        await notifyAdmins(messages);
      }
    } else {
      await ctx.reply(flex.slipNoOrder(cfg.adminUrl));
      if (!throttled(`slip-none:${ctx.userId}`, 5 * 60 * 1000)) {
        const messages = [{
          type: 'text',
          text: `📷 ${customer.displayName || ctx.userId} ส่งรูปมา แต่ไม่มีออเดอร์ค้างชำระ\n(ตรวจในแชท LINE OA)`,
        }];
        const imgMsg = await slipImages.save(image);
        if (imgMsg) messages.push(imgMsg);
        await notifyAdmins(messages);
      }
    }
  }

  async function onFollow(ctx) {
    const existing = store.getCustomer(ctx.userId);
    const customer = existing || (await ensureCustomer(ctx.userId));
    await ctx.reply(flex.welcome(cfg.adminUrl, resolveRates(customer, cfg.rates)));
    if (!existing && !throttled(`follow:${ctx.userId}`, 10 * 60 * 1000)) {
      await notifyAdmins(flex.adminNewCustomer(customer, 'ผู้ใช้ใหม่เพิ่มเพื่อน'));
    }
  }

  /* ---------- แอดมิน ---------- */
  async function adminReview(ctx, action, orderId) {
    if (!isAdmin(ctx.userId)) return;
    const order = store.getOrder(orderId);
    if (!order) return ctx.reply({ type: 'text', text: `ไม่พบออเดอร์ ${orderId}` });

    if (action === 'paid') {
      if (order.status === 'paid') {
        return ctx.reply({ type: 'text', text: `ออเดอร์ ${orderId} ยืนยันชำระไปแล้ว` });
      }
      await store.updateOrder(orderId, { status: 'paid', paidAt: nowTH() });
      const ok = await push(order.userId, flex.paidNotice(order));
      return ctx.reply({
        type: 'text',
        text: `✅ บันทึกชำระแล้ว ${orderId} (${flex.fmtBaht(order.amount)} บาท)${ok ? '\nแจ้งลูกค้าแล้ว' : '\n⚠ แจ้งลูกค้าไม่สำเร็จ ลองแจ้งเอง'}`,
      });
    }

    if (order.status === 'paid') {
      return ctx.reply({ type: 'text', text: `ออเดอร์ ${orderId} ชำระแล้ว ไม่สามารถปฏิเสธได้` });
    }
    await store.updateOrder(orderId, { status: 'rejected' });
    const ok = await push(order.userId, flex.rejectedNotice(order, cfg.adminUrl));
    return ctx.reply({
      type: 'text',
      text: `❌ บันทึกสลิปไม่ถูกต้อง ${orderId}${ok ? '\nแจ้งลูกค้าแล้ว' : '\n⚠ แจ้งลูกค้าไม่สำเร็จ'}`,
    });
  }

  async function approveUser(ctx, userId, thliveId) {
    const patch = { userId, status: 'approved' };
    if (thliveId) patch.thliveId = thliveId;
    if (!store.getCustomer(userId)) {
      const profile = await getProfileSafe(userId);
      patch.displayName = profile?.displayName || '';
    }
    const c = await store.upsertCustomer(patch);
    const ok = await push(userId, flex.approvedNotice());
    return ctx.reply({
      type: 'text',
      text: `✅ อนุมัติ ${c.displayName || userId} แล้ว${thliveId ? `\nTHLive ID: ${thliveId}` : ''}${ok ? '\nแจ้งลูกค้าแล้ว' : '\n⚠ แจ้งลูกค้าไม่สำเร็จ'}`,
    });
  }

  /* ---------- ประกาศ (broadcast) ---------- */
  // ผู้รับ: ถ้าเปิด REQUIRE_APPROVAL ส่งเฉพาะ approved, ถ้าปิดส่งทุกคนที่ไม่ถูกระงับ
  function broadcastRecipients() {
    const list = cfg.requireApproval
      ? store.listCustomers(['approved'])
      : store.listCustomers().filter((c) => c.status !== 'revoked');
    return [...new Set(list.map((c) => c.userId).filter(Boolean))];
  }

  async function startBroadcast(ctx, message) {
    if (!message) {
      return ctx.reply({ type: 'text', text: 'ใช้: /broadcast <ข้อความ>\nเช่น /broadcast วันนี้ปิดรับดันฟีดตั้งแต่ 22:00 ครับ' });
    }
    if (message.length > BROADCAST_MAX_CHARS) {
      return ctx.reply({ type: 'text', text: `ข้อความยาวเกินไป (${message.length}/${BROADCAST_MAX_CHARS} ตัวอักษร)` });
    }
    const count = broadcastRecipients().length;
    if (count === 0) {
      const by = {};
      store.listCustomers().forEach((c) => { by[c.status || '(ว่าง)'] = (by[c.status || '(ว่าง)'] || 0) + 1; });
      const summary = Object.entries(by).map(([k, v]) => `${k}: ${v}`).join(', ') || 'ไม่มีลูกค้าในระบบเลย';
      return ctx.reply({
        type: 'text',
        text: `ยังไม่มีลูกค้าที่จะส่งประกาศถึง\nREQUIRE_APPROVAL=${cfg.requireApproval ? 'เปิด (ส่งเฉพาะ approved)' : 'ปิด'}\nลูกค้าในระบบตามสถานะ: ${summary}`,
      });
    }

    const id = Date.now().toString(36);
    pendingBroadcasts.set(ctx.userId, { id, message, ts: Date.now() });
    return ctx.reply(flex.broadcastPreview({ id, message, count }));
  }

  async function sendBroadcast(ctx, id) {
    const p = pendingBroadcasts.get(ctx.userId);
    if (!p || p.id !== id || Date.now() - p.ts > BROADCAST_TTL_MS) {
      return ctx.reply({ type: 'text', text: 'ประกาศนี้หมดอายุหรือถูกส่ง/ยกเลิกไปแล้ว พิมพ์ /broadcast ใหม่อีกครั้ง' });
    }
    pendingBroadcasts.delete(ctx.userId); // ลบก่อนส่ง กันกดปุ่มซ้ำแล้วส่งสองรอบ

    const recipients = broadcastRecipients();
    let sent = 0;
    let failed = 0;
    for (let i = 0; i < recipients.length; i += MULTICAST_CHUNK) {
      const chunk = recipients.slice(i, i + MULTICAST_CHUNK);
      try {
        await client.multicast({ to: chunk, messages: [{ type: 'text', text: p.message }] });
        sent += chunk.length;
      } catch (err) {
        failed += chunk.length;
        logger.error('[broadcast] ส่งชุดที่', i / MULTICAST_CHUNK + 1, 'ไม่สำเร็จ:', err?.body || err?.message || err);
      }
    }

    const report = {
      type: 'text',
      text: `📢 ส่งประกาศเสร็จแล้ว\nสำเร็จ ${sent} คน${failed ? `\n⚠ ล้มเหลว ${failed} คน (ดู log เซิร์ฟเวอร์)` : ''}`,
    };
    try {
      await ctx.reply(report); // ถ้าส่งนานจน reply token หมดอายุ ให้ push แทน
    } catch (_) {
      await push(ctx.userId, report);
    }
  }

  async function adminCommand(ctx, textIn) {
    const [cmd, ...args] = textIn.split(/\s+/);
    switch (cmd.toLowerCase()) {
      case '/help':
        return ctx.reply({ type: 'text', text: flex.ADMIN_HELP });
      case '/pending': {
        const list = store.listOrders(OPEN_STATUSES, 10);
        if (list.length === 0) return ctx.reply({ type: 'text', text: 'ไม่มีรายการค้าง 🎉' });
        const lines = list.map(
          (o) => `${o.orderId}\n  ${o.displayName || o.userId.slice(0, 8)} | ${formatDuration(o.minutes)} | ${flex.fmtBaht(o.amount)}฿ | ${flex.STATUS_LABEL[o.status] || o.status}`
        );
        return ctx.reply({ type: 'text', text: `รายการค้าง (ล่าสุด ${list.length})\n${lines.join('\n')}` });
      }
      case '/broadcast':
        // ใช้ข้อความดิบหลังคำสั่ง (คงบรรทัดใหม่/ช่องว่าง) ไม่ใช้ args ที่ถูกตัดคำแล้ว
        return startBroadcast(ctx, textIn.slice(cmd.length).trim());
      case '/approve':
        if (!args[0]) return ctx.reply({ type: 'text', text: 'ใช้: /approve <userId> [THLiveID]' });
        return approveUser(ctx, args[0], args[1]);
      case '/revoke': {
        if (!args[0]) return ctx.reply({ type: 'text', text: 'ใช้: /revoke <userId>' });
        const c = store.getCustomer(args[0]);
        if (!c) return ctx.reply({ type: 'text', text: 'ไม่พบ userId นี้' });
        await store.upsertCustomer({ userId: args[0], status: 'revoked' });
        return ctx.reply({ type: 'text', text: `🚫 ระงับ ${c.displayName || args[0]} แล้ว` });
      }
      default:
        return ctx.reply({ type: 'text', text: 'ไม่รู้จักคำสั่ง พิมพ์ /help ดูคำสั่งทั้งหมด' });
    }
  }

  /* ---------- ตัวแยกประเภท event ---------- */
  async function onText(ctx) {
    const userText = ctx.event.message.text.trim();

    if (/^(myid|\/myid|ไอดีของฉัน)$/i.test(userText)) {
      return ctx.reply({ type: 'text', text: `userId ของคุณ:\n${ctx.userId}` });
    }
    if (userText.startsWith('/') && isAdmin(ctx.userId)) return adminCommand(ctx, userText);

    // ในกลุ่ม/ห้องแชท ไม่ตอบอะไรนอกจากคำสั่งแอดมิน (กันบอทรบกวนกลุ่ม)
    if (!ctx.isUser) return;

    const rate = checkRate(ctx.userId);
    if (rate === 'drop') return;
    if (rate === 'warn') {
      return ctx.reply({ type: 'text', text: 'ส่งข้อความถี่เกินไปครับ รอสักครู่แล้วลองใหม่นะครับ 🙏' });
    }

    // 1. ปุ่มริชเมนูช่อง 3: "ขอเพลง" (หรือพิมพ์ขอเพลง/เปิดเพลง/yt)
    if (MUSIC_TRIGGER_RE.test(userText)) {
      if (!cfg.line.liffId) {
        logger.error('[music] ไม่ได้ตั้งค่า LIFF_ID จึงสร้างลิงก์เครื่องเล่นเพลงไม่ได้');
        return ctx.reply({ type: 'text', text: 'ระบบฟังเพลงยังไม่พร้อมใช้งานครับ กรุณาแจ้งแอดมิน 🙏' });
      }
      const { url: liffUrl, query } = buildMusicUrl(cfg.line.liffId, userText.replace(MUSIC_TRIGGER_RE, ''));

      return ctx.reply({
        type: 'flex',
        altText: '🎵 เครื่องเล่นเพลง YouTube',
        contents: {
          type: 'bubble',
          body: {
            type: 'box',
            layout: 'vertical',
            contents: [
              { type: 'text', text: '🎵 เครื่องเล่นเพลง YouTube', weight: 'bold', size: 'lg', color: '#00B900' },
              { type: 'text', text: query ? `ค้นหา: "${query}"` : 'เปิดเครื่องเล่นเพลงเพื่อค้นหาและฟังเพลง', size: 'sm', color: '#888888', margin: 'xs', wrap: true },
            ],
          },
          footer: {
            type: 'box',
            layout: 'vertical',
            contents: [
              {
                type: 'button',
                style: 'primary',
                color: '#00B900',
                height: 'sm',
                action: {
                  type: 'uri',
                  label: '🎧 เปิดเครื่องเล่นเพลง (LIFF)',
                  uri: liffUrl,
                },
              },
            ],
          },
        },
      });
    }

    // 2. ปุ่มริชเมนูช่อง 1 & 2: "วิธีใช้งาน"
    if (userText === 'วิธีใช้งาน') return ctx.reply(flex.instruction(cfg.adminUrl));

    // 3. ปุ่มริชเมนูช่อง 4: "ติดต่อแอดมิน"
    if (userText === 'ติดต่อแอดมิน') {
      return ctx.reply({
        type: 'text',
        text: '📞 ติดต่อแอดมิน\n\nสามารถพิมพ์ข้อความหรือสอบถามเรื่องที่ต้องการทิ้งไว้ในแชทนี้ได้เลยครับ แอดมินจะรีบมาตอบกลับโดยเร็วที่สุดครับ 🙏',
      });
    }

    // 4. คำสั่งเช็คราคา/อัตราค่าบริการเดิม
    if (userText === 'ราคา' || userText === 'อัตราค่าบริการ') {
      const customer = store.getCustomer(ctx.userId);
      return ctx.reply(flex.welcome(cfg.adminUrl, resolveRates(customer, cfg.rates)));
    }

    // 5. ระบบถอดค่าเวลาสั่งจอง / QR Code เดิม
    const parsed = parseDuration(userText, { maxMinutes: cfg.maxMinutes });
    switch (parsed.type) {
      case 'none':
        return; // แชทปกติกับแอดมิน ไม่ต้องตอบ
      case 'ambiguous':
        return ctx.reply(flex.ambiguous(parsed.number));
      case 'toolarge':
        return ctx.reply(flex.tooLarge(parsed.maxMinutes, cfg.adminUrl));
      case 'invalid':
        return ctx.reply(flex.invalidTime(cfg.adminUrl));
      default:
        return confirmOrder(ctx, parsed.minutes);
    }
  }

  async function onPostback(ctx) {
    const params = new URLSearchParams(ctx.event.postback?.data || '');
    const a = params.get('a');

    // --- เพิ่มการจัดการ Postback จาก Rich Menu ---
    if (a === 'menu_yt') {
      return ctx.reply({
        type: 'text',
        text: '🎵 ระบบฟังเพลง YouTube\nพิมพ์ "ขอเพลง <ชื่อเพลง>" ได้เลยครับ เช่น:\nขอเพลง ความฝันกับจักรวาล',
      });
    }
    if (a === 'menu_qr') {
      const customer = store.getCustomer(ctx.userId);
      return ctx.reply(flex.welcome(cfg.adminUrl, resolveRates(customer, cfg.rates)));
    }

    // action ของแอดมิน: ตรวจสิทธิ์ก่อนเสมอ (ในกลุ่มก็ตรวจที่ userId คนกด)
    if (a === 'paid' || a === 'reject') return adminReview(ctx, a, params.get('o'));
    if (a === 'bc_send' || a === 'bc_cancel') {
      if (!isAdmin(ctx.userId)) return;
      if (a === 'bc_send') return sendBroadcast(ctx, params.get('b'));
      const p = pendingBroadcasts.get(ctx.userId);
      if (p && p.id === params.get('b')) pendingBroadcasts.delete(ctx.userId);
      return ctx.reply({ type: 'text', text: 'ยกเลิกประกาศแล้ว' });
    }
    if (a === 'approve_user') {
      if (!isAdmin(ctx.userId)) return;
      return approveUser(ctx, params.get('u'));
    }

    if (!ctx.isUser) return;
    const rate = checkRate(ctx.userId);
    if (rate !== 'ok') return;

    const m = parseInt(params.get('m'), 10);
    if (a === 'confirm') return confirmOrder(ctx, m);
    if (a === 'pick') {
      if (!Number.isInteger(m) || m <= 0 || m > cfg.maxMinutes) return ctx.reply(flex.invalidTime(cfg.adminUrl));
      return presentConfirm(ctx, m);
    }
    if (a === 'edit') {
      return ctx.reply({ type: 'text', text: 'พิมพ์เวลาใหม่ได้เลยครับ เช่น 8.30ชม หรือ 2:30' });
    }
  }

  async function route(ctx) {
    const { event } = ctx;
    if (!ctx.userId) return;

    if (event.type === 'follow') return onFollow(ctx);
    if (event.type === 'postback') return onPostback(ctx);
    if (event.type === 'message') {
      if (event.message.type === 'text') return onText(ctx);
      if (event.message.type === 'image' && ctx.isUser) {
        if (checkRate(ctx.userId) === 'drop') return;
        return onSlip(ctx);
      }
    }
  }

  // เรียกจาก webhook: ห้ามโยน error ออกไป และไม่ประมวลผลซ้ำเมื่อ LINE ส่ง event เดิมมาอีก
  async function handleEvent(event) {
    const id = event.webhookEventId;
    if (id) {
      if (seenEvents.has(id)) return;
      seenEvents.set(id, Date.now());
    }
    const ctx = makeCtx(event);
    try {
      await route(ctx);
    } catch (err) {
      // ดึงรายละเอียด Error จาก LINE SDK v3
      const details = err?.body || err?.originalError?.response?.data || err?.message || err;
      console.error('[event] จัดการ event ไม่สำเร็จ:', typeof details === 'object' ? JSON.stringify(details, null, 2) : details);

      if (!ctx.replied && ctx.isUser && event.replyToken) {
        try {
          await ctx.reply({ type: 'text', text: 'ขออภัยครับ ระบบขัดข้องชั่วคราว กรุณาลองใหม่อีกครั้ง หรือติดต่อแอดมินครับ 🙏' });
        } catch (_) {
          /* reply token อาจถูกใช้/หมดอายุแล้ว */
        }
      }
    }
  }

  return { handleEvent };
}

module.exports = { createHandlers };