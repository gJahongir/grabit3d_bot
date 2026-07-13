require('dotenv').config();
require('dns').setDefaultResultOrder('ipv4first');

const fs = require('fs');
const os = require('os');
const path = require('path');
const mongoose = require('mongoose');
const axios = require('axios');
const { Telegraf, Markup } = require('telegraf');

const { getImageEmbedding, getTextEmbedding, preloadModels } = require('./services/clipClient');
const { loadCatalog, findBestMatches, refreshCatalog, getCatalogInfo } = require('./services/vectorSearch');
const { describeImage } = require('./services/geminiVision');
const { searchCGTrader } = require('./services/cgtraderSearch');
const { createSession, getSession, getCurrentPage, nextPage, prevPage } = require('./services/userSession');
const { getStats, getRandomModel, incrementSearchCounts } = require('./services/statsService');

// ─── Muhit o'zgaruvchilarini tekshirish ──────────────────────────────────────
if (!process.env.BOT_TOKEN) {
  console.error('❌ BOT_TOKEN topilmadi. .env faylini tekshiring.');
  process.exit(1);
}
if (!process.env.MONGODB_URI) {
  console.error('❌ MONGODB_URI topilmadi. .env faylini tekshiring.');
  process.exit(1);
}

const bot = new Telegraf(process.env.BOT_TOKEN);

// ─── /start ──────────────────────────────────────────────────────────────────
bot.start((ctx) => {
  const name = ctx.from.first_name || 'do\'stim';
  ctx.reply(
    `Salom, ${name}! 👋\n\n` +
    `🤖 Men *Grabit3D Bot* — 3D modellar qidiruv yordamchisiman.\n\n` +
    `📸 *Rasm yuborib qidiring:*\n` +
    `Menga istalgan 3D model rasmini yuboring — men bazamdan o'xshash modellarni topib, arxiv faylini yuboraman.\n\n` +
    `✍️ *Matn yozib qidiring:*\n` +
    `"kreslo", "mashina", "bino" kabi so'z yozing — men shu turdagi modellarni topaman.\n\n` +
    `📋 *Komandalar:*\n` +
    `/help — barcha komandalar\n` +
    `/stats — bazadagi modellar statistikasi\n` +
    `/random — tasodifiy model ko'rish`,
    { parse_mode: 'Markdown' }
  );
});

// ─── /help ───────────────────────────────────────────────────────────────────
bot.help((ctx) => {
  ctx.reply(
    `📋 *Mavjud komandalar:*\n\n` +
    `/start — Botni boshlash\n` +
    `/help — Shu yordam xabari\n` +
    `/stats — Bazadagi modellar statistikasi\n` +
    `/random — Bazadan tasodifiy model\n` +
    `/refresh — Katalogni yangilash (yangi modellar)\n\n` +
    `📸 *Qidiruv usullari:*\n` +
    `• Rasm yuboring — o'xshash 3D modellar topiladi\n` +
    `• Matn yozing — tavsif bo'yicha qidiruv\n\n` +
    `💡 *Maslahat:* Aniqroq rasm yuborsangiz, natija ham aniqroq bo'ladi!`,
    { parse_mode: 'Markdown' }
  );
});

// ─── /stats ──────────────────────────────────────────────────────────────────
bot.command('stats', async (ctx) => {
  try {
    const stats = await getStats();
    const catalogInfo = getCatalogInfo();

    let text =
      `📊 <b>Grabit3D Statistika</b>\n\n` +
      `📦 Jami modellar: <b>${stats.totalModels}</b>\n` +
      `🧬 Embedding tayyor: <b>${stats.withEmbedding}</b>\n` +
      `📡 Kanallar soni: <b>${stats.channels.length}</b>\n`;

    if (stats.channels.length > 0) {
      text += `\n📡 <b>Kanallar:</b>\n`;
      text += stats.channels.map((ch) => `  • @${ch}`).join('\n');
    }

    if (Object.keys(stats.categories).length > 0) {
      text += `\n\n🏷 <b>Kategoriyalar:</b>\n`;
      for (const [cat, count] of Object.entries(stats.categories)) {
        text += `  • ${cat}: ${count} ta\n`;
      }
    }

    if (catalogInfo.loaded) {
      text += `\n🧠 Xotiradagi katalog: <b>${catalogInfo.count}</b> ta model`;
      if (catalogInfo.lastLoadTime) {
        text += `\n⏰ Oxirgi yuklash: ${catalogInfo.lastLoadTime.toLocaleString('uz-UZ')}`;
      }
    }

    ctx.reply(text, { parse_mode: 'HTML' });
  } catch (err) {
    console.error('/stats xatoligi:', err);
    ctx.reply('❌ Statistikani olishda xatolik yuz berdi.');
  }
});

// ─── /random ─────────────────────────────────────────────────────────────────
bot.command('random', async (ctx) => {
  try {
    const model = await getRandomModel();
    if (!model) {
      return ctx.reply('😕 Bazada hali hech qanday model yo\'q.');
    }

    try {
      await ctx.telegram.forwardMessage(ctx.chat.id, `@${model.channelUsername}`, model.messageId);
    } catch (fwdErr) {
      // Forward ishlamasa, ma'lumotni matn sifatida ko'rsatamiz
      console.warn(`Forward xatoligi (random): ${fwdErr.message}`);
    }

    let text =
      `🎲 *Tasodifiy model:*\n\n` +
      `📦 ${model.documentFileName}\n` +
      `📡 Manba: @${model.channelUsername}`;
    if (model.category) text += `\n🏷 Kategoriya: ${model.category}`;
    if (model.tags && model.tags.length > 0) text += `\n🔖 Teglar: ${model.tags.join(', ')}`;
    if (model.caption) text += `\n📝 ${model.caption.substring(0, 200)}`;

    ctx.reply(text, { parse_mode: 'Markdown' });
  } catch (err) {
    console.error('/random xatoligi:', err);
    ctx.reply('❌ Tasodifiy model olishda xatolik yuz berdi.');
  }
});

// ─── /refresh ────────────────────────────────────────────────────────────────
bot.command('refresh', async (ctx) => {
  try {
    const msg = await ctx.reply('🔄 Katalog yangilanmoqda...');
    const added = await refreshCatalog();
    const info = getCatalogInfo();
    await ctx.telegram.editMessageText(
      ctx.chat.id,
      msg.message_id,
      null,
      `✅ Katalog yangilandi!\n\n` +
      `➕ Yangi qo'shildi: ${added} ta\n` +
      `📦 Jami xotirada: ${info.count} ta model`
    );
  } catch (err) {
    console.error('/refresh xatoligi:', err);
    ctx.reply('❌ Katalogni yangilashda xatolik yuz berdi.');
  }
});

// ─── Rasm qidiruv ────────────────────────────────────────────────────────────
bot.on('photo', async (ctx) => {
  const statusMsg = await ctx.reply('🔍 Rasm tahlil qilinmoqda...');
  let tempImagePath = null;

  try {
    // 1. Rasmni yuklab olish
    const photos = ctx.message.photo;
    const fileId = photos[photos.length - 1].file_id;
    const fileLink = await ctx.telegram.getFileLink(fileId);

    const imageResponse = await axios.get(fileLink.href, { responseType: 'arraybuffer' });
    tempImagePath = path.join(os.tmpdir(), `grabit3d_query_${ctx.from.id}_${Date.now()}.jpg`);
    fs.writeFileSync(tempImagePath, Buffer.from(imageResponse.data));

    // 2. Parallel: CLIP embedding + Gemini Vision tahlil
    await updateStatus(ctx, statusMsg, '🧠 AI tahlil qilmoqda...');

    const base64Image = Buffer.from(imageResponse.data).toString('base64');
    const [queryEmbedding, geminiResult] = await Promise.allSettled([
      getImageEmbedding(tempImagePath),
      describeImage(base64Image, 'image/jpeg').catch((err) => {
        console.warn('Gemini Vision xatoligi (davom etiladi):', err.message);
        return null;
      })
    ]);

    if (queryEmbedding.status === 'rejected') {
      throw new Error('Rasm embedding hisoblashda xatolik: ' + queryEmbedding.reason?.message);
    }

    const embedding = queryEmbedding.value;
    const gemini = geminiResult.status === 'fulfilled' ? geminiResult.value : null;

    // 3. Gemini tavsifini ko'rsatish
    if (gemini && gemini.description) {
      await updateStatus(
        ctx, statusMsg,
        `🔎 *Topildi:* ${gemini.description}\n🔍 Bazadan mos model qidirilmoqda...`
      );
    } else {
      await updateStatus(ctx, statusMsg, '🔎 Bazadan mos model qidirilmoqda...');
    }

    // 4. Vektor qidiruv
    const matches = await findBestMatches(embedding, 10, 0.5);

    if (matches.length === 0) {
      // Bazada topilmadi — CGTrader'dan qidiramiz
      let fallbackText =
        '😕 Bazamda bunga o\'xshash model topilmadi.';

      if (gemini && gemini.keywords && gemini.keywords.length > 0) {
        await updateStatus(ctx, statusMsg, '🌐 Onlayn bazalardan qidirilmoqda...');
        const cgResults = await searchCGTrader(gemini.keywords.join(' '), 4);
        if (cgResults.length > 0) {
          fallbackText += '\n\n🌐 *Onlayn topilgan natijalar (CGTrader):*\n';
          cgResults.forEach((r, i) => {
            fallbackText += `\n${i + 1}. [${r.name}](${r.url})`;
          });
          fallbackText += '\n\n💡 Boshqa burchakdan rasm bilan ham sinab ko\'ring!';
        } else {
          fallbackText += '\n\n💡 Boshqa burchakdan olingan yoki aniqroq rasm bilan urinib ko\'ring.';
        }
      } else {
        fallbackText += '\n\n💡 Boshqa burchakdan olingan yoki aniqroq rasm bilan urinib ko\'ring.';
      }

      await ctx.telegram.editMessageText(
        ctx.chat.id, statusMsg.message_id, null,
        fallbackText,
        { parse_mode: 'Markdown', disable_web_page_preview: true }
      );
      return;
    }

    // 5. Natijalarni saqlash va statistika yangilash
    const session = createSession(
      ctx.from.id,
      matches,
      'image',
      gemini?.description || ''
    );

    incrementSearchCounts(matches.map((m) => m._id)).catch(() => {});

    // 6. Birinchi sahifani ko'rsatish
    await ctx.telegram.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
    await sendResultsPage(ctx, ctx.from.id, gemini);

  } catch (error) {
    console.error('Rasm qidiruv xatoligi:', error);
    ctx.reply('❌ Xatolik yuz berdi: ' + error.message);
  } finally {
    if (tempImagePath && fs.existsSync(tempImagePath)) {
      fs.unlinkSync(tempImagePath);
    }
  }
});

// ─── Matn qidiruv ───────────────────────────────────────────────────────────
bot.on('text', async (ctx) => {
  // Komandalarni o'tkazib yuborish (/ bilan boshlangan xabarlar)
  if (ctx.message.text.startsWith('/')) return;

  const query = ctx.message.text.trim();
  if (query.length < 2) {
    return ctx.reply('✍️ Kamida 2 ta harf yozing yoki rasm yuboring.');
  }
  if (query.length > 200) {
    return ctx.reply('⚠️ So\'rov juda uzun. Qisqaroq yozing.');
  }

  const statusMsg = await ctx.reply('🔍 Matn bo\'yicha qidirilmoqda...');

  try {
    // 1. Gemini orqali inglizchaga tarjima + kalit so'zlar olish
    let searchTerms = query;
    let geminiDesc = null;

    if (process.env.GEMINI_API_KEY) {
      try {
        const { GoogleGenAI } = require('@google/genai');
        const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
        const response = await ai.models.generateContent({
          model: process.env.GEMINI_MODEL || 'gemini-2.5-flash',
          contents: [
            {
              role: 'user',
              parts: [{
                text: `Foydalanuvchi 3D model qidirmoqda: "${query}". ` +
                  `Faqat toza JSON qaytar:\n` +
                  `{"english": "inglizcha qidiruv so'zi (masalan: modern wooden chair)", ` +
                  `"description": "foydalanuvchi nimani qidirmoqda - qisqa izoh o'zbek tilida"}`
              }]
            }
          ],
          config: { responseMimeType: 'application/json' }
        });

        const parsed = JSON.parse((response.text || '{}').replace(/```json|```/g, '').trim());
        if (parsed.english) searchTerms = parsed.english;
        if (parsed.description) geminiDesc = parsed.description;
      } catch (geminiErr) {
        console.warn('Gemini tarjima xatoligi (davom etiladi):', geminiErr.message);
      }
    }

    // 2. CLIP text embedding
    await updateStatus(ctx, statusMsg, `🧠 "${searchTerms}" qidirilmoqda...`);

    let textEmbedding;
    try {
      textEmbedding = await getTextEmbedding(searchTerms);
    } catch (embErr) {
      console.warn('Text embedding xatoligi, asl matn bilan urinilmoqda:', embErr.message);
      textEmbedding = await getTextEmbedding(query);
    }

    // 3. Vektor qidiruv (matn uchun threshold biroz pastroq)
    const matches = await findBestMatches(textEmbedding, 10, 0.4);

    if (matches.length === 0) {
      let fallbackText = `😕 "${query}" bo'yicha bazamda mos model topilmadi.`;

      // CGTrader'dan qidirish
      const cgResults = await searchCGTrader(searchTerms, 4);
      if (cgResults.length > 0) {
        fallbackText += '\n\n🌐 *Onlayn topilgan natijalar (CGTrader):*\n';
        cgResults.forEach((r, i) => {
          fallbackText += `\n${i + 1}. [${r.name}](${r.url})`;
        });
      } else {
        fallbackText += '\n\n💡 Boshqa so\'z bilan yoki rasm yuborib qidirib ko\'ring.';
      }

      await ctx.telegram.editMessageText(
        ctx.chat.id, statusMsg.message_id, null,
        fallbackText,
        { parse_mode: 'Markdown', disable_web_page_preview: true }
      );
      return;
    }

    // 4. Natijalarni saqlash
    createSession(ctx.from.id, matches, 'text', geminiDesc || query);
    incrementSearchCounts(matches.map((m) => m._id)).catch(() => {});

    // 5. Natijalarni ko'rsatish
    await ctx.telegram.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
    await sendResultsPage(ctx, ctx.from.id, { description: geminiDesc });

  } catch (error) {
    console.error('Matn qidiruv xatoligi:', error);
    ctx.reply('❌ Xatolik yuz berdi: ' + error.message);
  }
});

// ─── Inline tugmalar callback ────────────────────────────────────────────────
bot.on('callback_query', async (ctx) => {
  const data = ctx.callbackQuery.data;

  try {
    if (data === 'next_page') {
      const page = nextPage(ctx.from.id);
      if (!page) {
        return ctx.answerCbQuery('⏳ Sessiya tugagan. Qaytadan qidiring.');
      }
      await ctx.answerCbQuery(`📄 Sahifa ${page.page + 1}/${page.totalPages}`);
      await sendResultsPage(ctx, ctx.from.id, null, true);

    } else if (data === 'prev_page') {
      const page = prevPage(ctx.from.id);
      if (!page) {
        return ctx.answerCbQuery('⏳ Sessiya tugagan. Qaytadan qidiring.');
      }
      await ctx.answerCbQuery(`📄 Sahifa ${page.page + 1}/${page.totalPages}`);
      await sendResultsPage(ctx, ctx.from.id, null, true);

    } else if (data.startsWith('download_')) {
      // download_channelUsername_messageId
      const parts = data.split('_');
      const channelUsername = parts[1];
      const messageId = Number(parts[2]);

      await ctx.answerCbQuery('📥 Yuborilmoqda...');
      try {
        await ctx.telegram.forwardMessage(ctx.chat.id, `@${channelUsername}`, messageId);
      } catch (fwdErr) {
        console.error(`Forward xatoligi:`, fwdErr.message);
        await ctx.reply(
          `⚠️ Faylni yuborib bo'lmadi — fayl kanaldan o'chirilgan yoki bot kanalga kira olmayapti.`
        );
      }

    } else if (data === 'cgtrader_search') {
      const session = getSession(ctx.from.id);
      if (!session) {
        return ctx.answerCbQuery('⏳ Sessiya tugagan.');
      }
      await ctx.answerCbQuery('🌐 CGTrader\'dan qidirilmoqda...');

      const cgResults = await searchCGTrader(session.queryDescription || 'furniture 3d model', 5);
      if (cgResults.length > 0) {
        let text = '🌐 *CGTrader natijalar:*\n';
        cgResults.forEach((r, i) => {
          text += `\n${i + 1}. [${r.name}](${r.url})`;
        });
        await ctx.reply(text, { parse_mode: 'Markdown', disable_web_page_preview: true });
      } else {
        await ctx.reply('😕 CGTrader\'da ham topilmadi.');
      }
    }
  } catch (err) {
    console.error('Callback xatoligi:', err);
    ctx.answerCbQuery('❌ Xatolik yuz berdi').catch(() => {});
  }
});

// ─── Yordamchi funksiyalar ───────────────────────────────────────────────────

/**
 * Natijalar sahifasini chiroyli formatda ko'rsatadi (inline tugmalar bilan).
 */
async function sendResultsPage(ctx, userId, geminiInfo, isEdit = false) {
  const pageData = getCurrentPage(userId);
  if (!pageData || pageData.items.length === 0) {
    return ctx.reply('😕 Natija topilmadi.');
  }

  const session = getSession(userId);

  // Sarlavha
  let text = '';
  if (!isEdit && geminiInfo?.description) {
    text += `🤖 *AI tahlili:* ${geminiInfo.description}\n\n`;
  }
  text += `📦 *Natijalar* (sahifa ${pageData.page + 1}/${pageData.totalPages}, jami ${session.results.length} ta):\n\n`;

  // Har bir natija
  for (let i = 0; i < pageData.items.length; i++) {
    const match = pageData.items[i];
    const percent = Math.round(match.score * 100);
    const num = pageData.page * session.pageSize + i + 1;

    text += `*${num}.* 📦 \`${match.documentFileName}\`\n`;
    text += `    🎯 O'xshashlik: *${percent}%*\n`;
    text += `    📡 Manba: @${match.channelUsername}\n`;
    if (match.category) text += `    🏷 ${match.category}\n`;
    text += `\n`;
  }

  // Inline tugmalar
  const buttons = [];

  // Yuklab olish tugmalari (har bir natija uchun)
  const downloadRow = pageData.items.map((match, i) => {
    const num = pageData.page * session.pageSize + i + 1;
    return Markup.button.callback(`⬇️ #${num}`, `download_${match.channelUsername}_${match.messageId}`);
  });
  buttons.push(downloadRow);

  // Navigatsiya tugmalari
  const navRow = [];
  if (pageData.hasPrev) navRow.push(Markup.button.callback('⬅️ Oldingi', 'prev_page'));
  if (pageData.hasNext) navRow.push(Markup.button.callback('Keyingi ➡️', 'next_page'));
  if (navRow.length > 0) buttons.push(navRow);

  // CGTrader qidirish tugmasi
  buttons.push([Markup.button.callback('🌐 CGTrader\'dan ham qidirish', 'cgtrader_search')]);

  const keyboard = Markup.inlineKeyboard(buttons);

  if (isEdit) {
    try {
      await ctx.editMessageText(text, { parse_mode: 'Markdown', ...keyboard });
    } catch (editErr) {
      // Agar edit ishlamasa (masalan, xabar o'zgarmagan bo'lsa), yangi xabar yuboramiz
      await ctx.reply(text, { parse_mode: 'Markdown', ...keyboard });
    }
  } else {
    await ctx.reply(text, { parse_mode: 'Markdown', ...keyboard });
  }
}

/**
 * Status xabarini yangilaydi (xatolikni yashiradi).
 */
async function updateStatus(ctx, statusMsg, text) {
  try {
    await ctx.telegram.editMessageText(
      ctx.chat.id,
      statusMsg.message_id,
      null,
      text,
      { parse_mode: 'Markdown' }
    );
  } catch (err) {
    // Xabar o'zgarmagan bo'lishi mumkin — e'tiborsiz qoldiramiz
  }
}

// ─── Xatolik boshqaruvi ─────────────────────────────────────────────────────
bot.catch((err, ctx) => {
  console.error('Bot xatoligi:', err);
  if (ctx) {
    ctx.reply('❌ Kutilmagan xatolik yuz berdi. Iltimos, qaytadan urinib ko\'ring.')
      .catch(() => {});
  }
});

// ─── Botni ishga tushirish ──────────────────────────────────────────────────
async function main() {
  try {
    await mongoose.connect(process.env.MONGODB_URI);
    console.log('✅ MongoDB ulandi');
  } catch (err) {
    console.error('❌ MongoDB ulanishida xatolik:', err.message);
    process.exit(1);
  }

  try {
    const count = await loadCatalog(true);
    console.log(`📦 Katalogda ${count} ta model tayyor`);
  } catch (err) {
    console.error('⚠️ Katalog yuklanmadi (bot ishlashda davom etadi):', err.message);
  }

  // CLIP modellarini oldindan yuklash (birinchi qidiruvda timeout bo'lmasligi uchun)
  await preloadModels();

  bot.launch();
  console.log('');
  console.log('═══════════════════════════════════════════');
  console.log('  🤖 Grabit3D Bot ishga tushdi!');
  console.log('  📸 Rasm qidiruv ✅');
  console.log('  ✍️  Matn qidiruv ✅');
  console.log('  🌐 CGTrader fallback ✅');
  console.log('  📊 Statistika ✅');
  console.log('═══════════════════════════════════════════');
  console.log('');
}

main().catch((err) => {
  console.error('Ishga tushirishda xatolik:', err);
  process.exit(1);
});

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));