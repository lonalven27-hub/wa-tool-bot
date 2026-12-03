const TelegramBot = require('node-telegram-bot-api');
const { default: makeWASocket, useMultiFileAuthState, DisconnectReason } = require('@whiskeysockets/baileys');

const bot = new TelegramBot(process.env.BOT_TOKEN, { polling: true });
console.log("WA-TOOL Real Pair Bot Running...");

bot.onText(/\/start/, (msg) => {
  bot.sendMessage(msg.chat.id, "Welcome to WA-TOOL 🔥\n\nTo pair your WhatsApp:\n/pair 2349049253105");
});

bot.onText(/\/pair (.+)/, async (msg, match) => {
  const num = match[1].replace(/[^0-9]/g, '');
  if (num.length < 10) return bot.sendMessage(msg.chat.id, "Number no correct. Try: /pair 2349049253105");

  bot.sendMessage(msg.chat.id, "⏳ Connecting to WhatsApp server... wait 5 sec...");

  try {
    const { state, saveCreds } = await useMultiFileAuthState('auth_' + num);
    const sock = makeWASocket({ auth: state, printQRInTerminal: false, browser: ["WA-TOOL", "Chrome", "1.0"] });
    sock.ev.on('creds.update', saveCreds);

    // THIS IS THE REAL CODE FROM WHATSAPP
    const code = await sock.requestPairingCode(num);
    bot.sendMessage(msg.chat.id, `✅ Real Pair Code for *${num}*:\n\nYour Pair Code: *${code}*\n\nGo WhatsApp > Linked Devices > Link with phone number > Enter this code FAST!`, { parse_mode: 'Markdown' });

    sock.ev.on('connection.update', async (u) => {
      if (u.connection === 'open') {
        bot.sendMessage(msg.chat.id, "🎉 PAIRED! WhatsApp don connect! Now go WhatsApp type .menu");
      }
    });
  } catch (e) {
    bot.sendMessage(msg.chat.id, "❌ Error: " + e.message + "\nTry again with correct number.");
  }
});

bot.onText(/\/ping/, (msg) => bot.sendMessage(msg.chat.id, "pong - WA-TOOL dey alive!"));
