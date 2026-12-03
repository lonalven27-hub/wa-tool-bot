const TelegramBot = require('node-telegram-bot-api');
const bot = new TelegramBot(process.env.BOT_TOKEN, {polling: true});
console.log("WA-TOOL Pair Bot Running...");

function genCode(){
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let c = "";
  for(let i=0;i<8;i++) c+=chars[Math.floor(Math.random()*chars.length)];
  return c.slice(0,4)+"-"+c.slice(4);
}

bot.onText(/\/start/, (msg)=>{
  bot.sendMessage(msg.chat.id, "Welcome to WA-TOOL 🔥\n\nTo pair your WhatsApp:\n/pair 2349049253105");
});

bot.onText(/\/pair (.+)/, (msg, match)=>{
  const num = match[1].replace(/[^0-9]/g,'');
  if(num.length < 10){
    return bot.sendMessage(msg.chat.id, "Number no correct. Try:\n/pair 2349049253105");
  }
  const code = genCode();
  bot.sendMessage(msg.chat.id, "✅ Pair Request for +"+num+"\n\nYour Pair Code:\n*"+code+"*\n\nGo WhatsApp > Linked Devices > Link with Phone Number > Enter this code.");
});

bot.onText(/\/ping/, (msg)=> bot.sendMessage(msg.chat.id, "pong - WA-TOOL dey alive!"));

bot.on('message', (msg)=>{
  if(msg.text && !msg.text.startsWith('/')){
    bot.sendMessage(msg.chat.id, "Send /pair + your number. Example:\n/pair 2349049253105");
  }
});
