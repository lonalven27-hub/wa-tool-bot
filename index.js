const TelegramBot = require('node-telegram-bot-api');
const { default: makeWASocket, useMultiFileAuthState, fetchLatestBaileysVersion } = require('@whiskeysockets/baileys');

const bot = new TelegramBot(process.env.BOT_TOKEN, { polling: true });
console.log("WA-TOOL Pair Bot Running...");

bot.onText(/\/start/, (msg) => {
  bot.sendMessage(msg.chat.id, "Welcome to WA-TOOL 🔥\n\n/pair 2349049253105");
});

bot.onText(/\/pair (.+)/, async (msg, match) => {
  const num = match[1].replace(/[^0-9]/g, '');
  if (num.length < 10) return bot.sendMessage(msg.chat.id, "Number no correct. Try: /pair 2349049253105");
  bot.sendMessage(msg.chat.id, "⏳ Generating code... send /pair ONLY ONCE");

  try {
    const { version } = await fetchLatestBaileysVersion();
    // REUSE same folder - no new device every time, so e go connect FAST
    const folder = 'auth_' + num;
    const { state, saveCreds } = await useMultiFileAuthState(folder);

    const sock = makeWASocket({
      version,
      auth: state,
      printQRInTerminal: false,
      browser: ["Ubuntu", "Chrome", "20.0.04"],
      markOnlineOnConnect: false,
      syncFullHistory: false,
      shouldSyncHistoryMessage: false,
      generateHighQualityLinkPreview: false,
      getMessage: async () => undefined
    });
    sock.ev.on('creds.update', saveCreds);
    await new Promise(r => setTimeout(r, 3000));

    const code = await sock.requestPairingCode(num);
    bot.sendMessage(msg.chat.id, `✅ PAIR CODE for *${num}*:\n\n*${code}*\n\nEnter am NOW, keep WhatsApp open + phone on charger + on WiFi`, { parse_mode: 'Markdown' });

    sock.ev.on('connection.update', (u) => {
      if (u.connection === 'open') bot.sendMessage(msg.chat.id, "🎉 PAIRED! WhatsApp don connect!");
    });
  } catch (e) {
    bot.sendMessage(msg.chat.id, "❌ Error: " + e.message);
  }
});

bot.onText(/\/ping/, (msg) => bot.sendMessage(msg.chat.id, "pong - WA-TOOL dey alive!"));
