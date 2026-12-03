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
  bot.sendMessage(msg.chat.id, "⏳ Generating REAL pairing code... wait, send /pair ONLY ONCE");

  try {
    const { version } = await fetchLatestBaileysVersion();
    const folder = 'auth_' + num + '_' + Date.now();
    const { state, saveCreds } = await useMultiFileAuthState(folder);

    const sock = makeWASocket({
      version,
      auth: state,
      printQRInTerminal: false,
      // THIS IS THE FIX - must look like real Chrome, not WA-TOOL
      browser: ["Ubuntu", "Chrome", "20.0.04"],
      markOnlineOnConnect: false,
      syncFullHistory: false
    });
    sock.ev.on('creds.update', saveCreds);

    // Wait for WhatsApp to open connection
    await new Promise(r => setTimeout(r, 4000));

    const code = await sock.requestPairingCode(num);
    bot.sendMessage(msg.chat.id, `✅ PAIR CODE for *${num}*:\n\n*${code}*\n\nWhatsApp > Linked Devices > Link a device > Link with phone number > Enter this code NOW! E go expire in 30 sec.`, { parse_mode: 'Markdown' });

    sock.ev.on('connection.update', (u) => {
      if (u.connection === 'open') bot.sendMessage(msg.chat.id, "🎉 PAIRED! WhatsApp don connect!");
    });
  } catch (e) {
    bot.sendMessage(msg.chat.id, "❌ Error: " + e.message + "\nWait 1 min, send /pair again ONCE.");
  }
});

bot.onText(/\/ping/, (msg) => bot.sendMessage(msg.chat.id, "pong - WA-TOOL dey alive!"));
