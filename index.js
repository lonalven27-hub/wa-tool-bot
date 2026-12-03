const TelegramBot = require('node-telegram-bot-api');
const { default: makeWASocket, useMultiFileAuthState } = require('@whiskeysockets/baileys');

const bot = new TelegramBot(process.env.BOT_TOKEN, { polling: true });
console.log("WA-TOOL Real Pair Bot Running...");

bot.onText(/\/start/, (msg) => {
  bot.sendMessage(msg.chat.id, "Welcome to WA-TOOL 🔥\n\nTo pair:\n/pair 2349049253105");
});

bot.onText(/\/pair (.+)/, async (msg, match) => {
  const num = match[1].replace(/[^0-9]/g, '');
  if (num.length < 10) return bot.sendMessage(msg.chat.id, "Number no correct. Try: /pair 2349049253105");
  bot.sendMessage(msg.chat.id, "⏳ Connecting to WhatsApp server... wait 8 sec, no send another /pair");

  try {
    // Use fresh folder every time so old corrupt auth no block am
    const folder = 'auth_' + num + '_' + Date.now();
    const { state, saveCreds } = await useMultiFileAuthState(folder);
    const sock = makeWASocket({ auth: state, printQRInTerminal: false, browser: ["WA-TOOL", "Chrome", "1.0"] });
    sock.ev.on('creds.update', saveCreds);

    // WAIT for socket to open before asking for code - this is the fix
    await new Promise(r => setTimeout(r, 3000));

    const code = await sock.requestPairingCode(num);
    bot.sendMessage(msg.chat.id, `✅ REAL Pair Code for *${num}*:\n\nCode: *${code}*\n\nGo WhatsApp > Linked Devices > Link with phone number > Enter code FAST!`, { parse_mode: 'Markdown' });

    sock.ev.on('connection.update', (u) => {
      if (u.connection === 'open') bot.sendMessage(msg.chat.id, "🎉 PAIRED! WhatsApp don connect!");
    });
  } catch (e) {
    bot.sendMessage(msg.chat.id, "❌ Error: " + e.message + "\nWait 30 sec, send /pair again - only ONCE, no spam.");
  }
});

bot.onText(/\/ping/, (msg) => bot.sendMessage(msg.chat.id, "pong - WA-TOOL dey alive!"));
