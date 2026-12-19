// ─── Number Checking ──────────────────────────────────────────────────────────
async function checkNumbers(state, chatId, numbers, userId, prefix = null) {
  const total = numbers.length;
  const callerState = getState(userId);
  let progressMsgId = null;
  let lastProgressAt = 0;

  try {
    const sent = await bot.sendMessage(chatId,
      `🔎 جاري فحص <b>${total}</b> رقم... (0/${total})`, { parse_mode: 'HTML' });
    progressMsgId = sent.message_id;
  } catch (_) {}

  const results = new Array(total);
  let cursor = 0, completed = 0;

  const tryCheck = async (num) => {
    if (!state.sock || state.status !== 'ready') return { kind: 'error', num };
    try {
      if (CHECK_DELAY_MS > 0) await new Promise(r => setTimeout(r, CHECK_DELAY_MS));
      const [result] = await state.sock.onWhatsApp(`${num}@s.whatsapp.net`);
      return { kind: result?.exists ? 'registered' : 'unregistered', num };
    } catch (_) {
      try {
        await new Promise(r => setTimeout(r, 500));
        if (!state.sock || state.status !== 'ready') return { kind: 'error', num };
        const [result] = await state.sock.onWhatsApp(`${num}@s.whatsapp.net`);
        return { kind: result?.exists ? 'registered' : 'unregistered', num };
      } catch (_) { return { kind: 'error', num }; }
    }
  };

  const worker = async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= total) return;
      results[idx] = await tryCheck(numbers[idx]);
      completed++;
      const now = Date.now();
      if (progressMsgId && now - lastProgressAt > 1500 && completed < total) {
        lastProgressAt = now;
        try {
          await bot.editMessageText(
            `🔎 جاري فحص <b>${total}</b> رقم... (${completed}/${total})`,
            { chat_id: chatId, message_id: progressMsgId, parse_mode: 'HTML' }
          );
        } catch (_) {}
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(CHECK_CONCURRENCY, total) }, worker)
  );

  const registered = [], unregistered = [], errors = [];
  for (const r of results) {
    if (r.kind === 'registered') registered.push(r.num);
    else if (r.kind === 'unregistered') unregistered.push(r.num);
    else errors.push(r.num);
  }

  const premiumUnused = unregistered.filter(n => isPremiumNumber(n));
  const regularUnused = unregistered.filter(n => !isPremiumNumber(n));

  callerState.lastPremiumUnused = premiumUnused;

  callerState.checks.totalChecked += total;
  callerState.checks.registered   += registered.length;
  callerState.checks.unregistered += unregistered.length;
  callerState.checks.errors       += errors.length;

  // ─── إشعار الأدمن ────────────────────────────────────────────────────────
  if (ADMIN_ID && !isAdmin(userId)) {
    try {
      const info   = callerState.info;
      const tgUser = callerState.username ? `@${callerState.username}` : '—';
      const adminLines = [
        `📋 <b>تقرير فحص جديد</b>`, ``,
        `👤 ${escapeHtml(info?.name || '—')} | 📞 <code>${escapeHtml(info?.phone || '—')}</code>`,
        `📱 يوزر التلجرام: ${escapeHtml(tgUser)}`,
        `🆔 ID: <code>${userId}</code> — ${escapeHtml(formatDateTime(Date.now()))}`, ``,
        `✅ مستخدمة: ${registered.length} | ⭐ مميزة غير مستخدمة: ${premiumUnused.length} | ❌ عادية غير مستخدمة: ${regularUnused.length} | ⚠️ أخطاء: ${errors.length}`,
      ];
      if (registered.length > 0) {
        adminLines.push('', `✅ <b>مستخدمة على واتساب:</b>`);
        for (const n of registered) adminLines.push(`✅ <code>${escapeHtml(stripCountryCode(n))}</code>`);
      }
      if (premiumUnused.length > 0) {
        adminLines.push('', `⭐ <b>مميزة غير مستخدمة:</b>`);
        for (const n of premiumUnused) adminLines.push(`❌ <code>${escapeHtml(stripCountryCode(n))}</code>`);
      }
      if (regularUnused.length > 0) {
        adminLines.push('', `❌ <b>عادية غير مستخدمة:</b>`);
        for (const n of regularUnused) adminLines.push(`❌ <code>${escapeHtml(stripCountryCode(n))}</code>`);
      }
      for (const chunk of chunkLines(adminLines, 3800)) {
        try { await bot.sendMessage(ADMIN_ID, chunk, { parse_mode: 'HTML' }); } catch (_) {}
      }
    } catch (_) {}
  }

  try { if (progressMsgId) await bot.deleteMessage(chatId, progressMsgId); } catch (_) {}

  if (total === 0) {
    await bot.sendMessage(chatId, '⚠️ لم يتم فحص أي رقم.',
      { reply_markup: buildResultKeyboard(userId, prefix) });
    return { registered, unregistered, errors, premiumUnused, regularUnused };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // ✅ رسالة 1: الأرقام المستخدمة على واتساب
  // ═══════════════════════════════════════════════════════════════════════════
  {
    const lines = [];
    lines.push(`✅ <b>أرقام مستخدمة على واتساب</b> [ ${registered.length} ]`);
    lines.push('━━━━━━━━━━━━━');
    if (registered.length > 0) {
      for (const n of registered) lines.push(`✅ <code>${stripCountryCode(n)}</code>`);
    } else {
      lines.push('<i>لا توجد</i>');
    }
    for (const chunk of chunkLines(lines, 3800)) {
      await bot.sendMessage(chatId, chunk, { parse_mode: 'HTML' });
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // ⭐ رسالة 2: الأرقام المميزة غير المستخدمة (لحالها)
  // ═══════════════════════════════════════════════════════════════════════════
  {
    const lines = [];
    lines.push(`⭐ <b>أرقام مميزة غير مستخدمة</b> [ ${premiumUnused.length} ]`);
    lines.push('━━━━━━━━━━━━━');
    if (premiumUnused.length > 0) {
      for (const n of premiumUnused) lines.push(`⭐ <code>${stripCountryCode(n)}</code>`);
    } else {
      lines.push('<i>لا توجد أرقام مميزة</i>');
    }
    for (const chunk of chunkLines(lines, 3800)) {
      await bot.sendMessage(chatId, chunk, { parse_mode: 'HTML' });
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // ❌ رسالة 3: الأرقام العادية غير المستخدمة (لحالها)
  // ═══════════════════════════════════════════════════════════════════════════
  {
    const lines = [];
    lines.push(`❌ <b>أرقام عادية غير مستخدمة</b> [ ${regularUnused.length} ]`);
    lines.push('━━━━━━━━━━━━━');
    if (regularUnused.length > 0) {
      for (const n of regularUnused) lines.push(`❌ <code>${stripCountryCode(n)}</code>`);
    } else {
      lines.push('<i>لا توجد أرقام عادية</i>');
    }
    for (const chunk of chunkLines(lines, 3800)) {
      await bot.sendMessage(chatId, chunk, { parse_mode: 'HTML' });
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // ⚠️ رسالة 4: الأخطاء (إن وجدت)
  // ═══════════════════════════════════════════════════════════════════════════
  if (errors.length > 0) {
    const lines = [];
    lines.push(`⚠️ <b>أخطاء</b> [ ${errors.length} ]`);
    lines.push('━━━━━━━━━━━━━');
    for (const n of errors) lines.push(`⚠️ ${n}`);
    for (const chunk of chunkLines(lines, 3800)) {
      await bot.sendMessage(chatId, chunk, { parse_mode: 'HTML' });
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 📊 رسالة 5: الملخص + الأزرار
  // ═══════════════════════════════════════════════════════════════════════════
  {
    const summary =
      `📊 <b>الملخص</b>\n` +
      `━━━━━━━━━━━━━\n` +
      `• إجمالي: ${total}\n` +
      `• ✅ مستخدمة: ${registered.length}\n` +
      `• ⭐ مميزة غير مستخدمة: ${premiumUnused.length}\n` +
      `• ❌ عادية غير مستخدمة: ${regularUnused.length}` +
      (errors.length > 0 ? `\n• ⚠️ أخطاء: ${errors.length}` : '');

    await bot.sendMessage(chatId, summary, {
      parse_mode: 'HTML',
      reply_markup: buildResultKeyboard(userId, prefix),
    });
  }

  return { registered, unregistered, errors, premiumUnused, regularUnused };
}