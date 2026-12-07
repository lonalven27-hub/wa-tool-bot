// language: JavaScript, file: bot.js, target: Termux
import * as baileys from '@whiskeysockets/baileys';
import pino from 'pino';
import http from 'node:http';

// ======================================
// BAILEYS INITIALIZATION
// ======================================
const makeWASocket = baileys.default?.default || baileys.default || baileys.makeWASocket;
const { useMultiFileAuthState, DisconnectReason } = baileys;

if (typeof makeWASocket !== 'function') {
  throw new Error('Baileys makeWASocket export is unavailable.');
}
if (!useMultiFileAuthState) {
  throw new Error('Baileys authentication module is unavailable.');
}

// ======================================
// CONFIGURATION
// ======================================
const PHONE_NUMBER = process.env.PHONE_NUMBER;
const OWNER_NUMBER = (process.env.OWNER_NUMBER || '').replace(/\D/g, '');
const PREFIX = '.';
const START_TIME = Date.now();

let reconnectTimer = null;
let pairingRequested = false;
let currentSocket = null;

// In-memory state (resets on restart)
const groupSettings = new Map();
const warnings = new Map();
const spamTracker = new Map();

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const cleanJid = jid => (jid || '').split(':')[0];
const getNumber = jid => (jid || '').split('@')[0].replace(/\D/g, '');

function getText(msg) {
  const m = msg.message || {};
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    ''
  ).trim();
}

function getTargets(msg, args) {
  const context = msg.message?.extendedTextMessage?.contextInfo;
  if (context?.mentionedJid?.length) return context.mentionedJid;
  if (context?.participant) return [context.participant];
  const number = args.replace(/\D/g, '');
  if (number.length >= 7) return [`${number}@s.whatsapp.net`];
  return [];
}

function getSettings(jid) {
  if (!groupSettings.has(jid)) {
    groupSettings.set(jid, {
      antilink: false,
      antispam: false,
      rules: 'Be respectful and follow the group rules.'
    });
  }
  return groupSettings.get(jid);
}

function getWarningKey(jid, user) { return `${jid}:${cleanJid(user)}`; }
function getWarnings(jid, user) { return warnings.get(getWarningKey(jid, user)) || 0; }
function addWarning(jid, user) {
  const key = getWarningKey(jid, user);
  const count = getWarnings(jid, user) + 1;
  warnings.set(key, count);
  return count;
}
function resetWarnings(jid, user) { warnings.delete(getWarningKey(jid, user)); }

function isOwner(sender) {
  return Boolean(OWNER_NUMBER && getNumber(sender) === OWNER_NUMBER);
}

async function sendReply(sock, jid, msg, text) {
  return sock.sendMessage(jid, { text: String(text) }, { quoted: msg });
}

function formatRuntime() {
  const seconds = Math.floor((Date.now() - START_TIME) / 1000);
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return `${days}d ${hours}h ${minutes}m ${seconds % 60}s`;
}

function getMenu() {
  return `
╭━━━〔 WA TOOL BOT V3 〕━━━╮
GENERAL: .menu .ping .alive .owner .runtime .server .time .info .echo .dice .flip .joke .fact .quote .8ball .choose .truth .dare .riddle .compliment
GROUP: .add .kick .promote .demote .mute .unmute .tagall .hidetag .admins .members .groupinfo .subject .gcstatus .desc .link .revoke .group open/close
MODERATION: .warn .warnings .resetwarn .antilink on/off .antispam on/off .delete
RULES: .setrules .rules
OWNER: .setbio .broadcast
╰━━━━━━━━━━━━━━━━━━━━━━╯
Prefix: . | Bot: WA TOOL BOT
`;
}

async function handleCommand(sock, msg) {
  const jid = msg.key.remoteJid;
  const sender = msg.key.participant || jid;
  const text = getText(msg);

  if (!text.startsWith(PREFIX)) return;

  const parts = text.slice(PREFIX.length).trim().split(/\s+/);
  const command = (parts.shift() || '').toLowerCase();
  const args = parts.join(' ');
  if (!command) return;

  const reply = text => sendReply(sock, jid, msg, text);
  console.log('CMD:', command, 'FROM:', sender);

  // GENERAL
  if (command === 'menu' || command === 'help') return reply(getMenu());
  if (command === 'ping') return reply('Pong! WA TOOL BOT is online.');
  if (command === 'alive') return reply('🟢 WA TOOL BOT IS ALIVE!');
  if (command === 'owner') return reply(OWNER_NUMBER ? `Owner: https://wa.me/${OWNER_NUMBER}` : 'Owner not set.');
  if (command === 'runtime') return reply('Runtime: ' + formatRuntime());
  if (command === 'server') return reply(`Node: ${process.version}\nPlatform: ${process.platform}\nUptime: ${formatRuntime()}`);
  if (command === 'time') return reply(new Date().toLocaleString());
  if (command === 'echo') return reply(args || 'Usage: .echo Hello');
  if (command === 'dice') return reply('🎲 ' + (Math.floor(Math.random() * 6) + 1));
  if (command === 'flip') return reply(Math.random() < 0.5 ? 'Heads!' : 'Tails!');

  if (command === 'joke') {
    const items = ['Why do programmers prefer dark mode? Because light attracts bugs.', 'There are 10 types of people: binary and non-binary.'];
    return reply(items[Math.floor(Math.random() * items.length)]);
  }
  if (command === 'fact') {
    const items = ['Octopuses have three hearts.', 'Bananas are botanically berries.'];
    return reply(items[Math.floor(Math.random() * items.length)]);
  }
  if (command === 'quote') {
    const items = ['Great things take time.', 'Small steps lead to big achievements.'];
    return reply(items[Math.floor(Math.random() * items.length)]);
  }
  if (command === '8ball') {
    const items = ['Yes!', 'No.', 'Ask again later.', 'Absolutely!', 'Maybe!'];
    return reply(items[Math.floor(Math.random() * items.length)]);
  }
  if (command === 'choose') {
    const opts = args.split('|').map(x => x.trim()).filter(Boolean);
    if (opts.length < 2) return reply('Example: .choose Football | Basketball');
    return reply('My choice: ' + opts[Math.floor(Math.random() * opts.length)]);
  }
  if (command === 'truth') {
    const items = ['What is your biggest dream?', 'What is your funniest memory?'];
    return reply(items[Math.floor(Math.random() * items.length)]);
  }
  if (command === 'dare') {
    const items = ['Tell everyone a funny story.', 'Name three things you are grateful for.'];
    return reply(items[Math.floor(Math.random() * items.length)]);
  }
  if (command === 'riddle') {
    const items = ['What has keys but cannot open locks? A piano.', 'What gets wetter as it dries? A towel.'];
    return reply(items[Math.floor(Math.random() * items.length)]);
  }
  if (command === 'compliment') {
    const items = ['You have great potential!', 'Keep being creative!'];
    return reply(items[Math.floor(Math.random() * items.length)]);
  }

  // OWNER
  if (command === 'setbio') {
    if (!isOwner(sender)) return reply('Owner only.');
    if (!args) return reply('Usage: .setbio New bio');
    await sock.updateProfileStatus(args);
    return reply('Bio updated.');
  }

  // GROUP-ONLY GATE
  const groupCommands = ['add', 'kick', 'promote', 'demote', 'mute', 'unmute', 'tagall', 'hidetag', 'admins', 'members', 'groupinfo', 'subject', 'gcstatus', 'desc', 'link', 'revoke', 'group', 'warn', 'warnings', 'resetwarn', 'antilink', 'antispam', 'setrules', 'rules', 'count', 'delete'];
  if (!groupCommands.includes(command)) return;
  if (!jid.endsWith('@g.us')) return reply('Group only.');

  const metadata = await sock.groupMetadata(jid);
  const settings = getSettings(jid);
  const senderData = metadata.participants.find(p => cleanJid(p.id) === cleanJid(sender));
  const botData = metadata.participants.find(p => cleanJid(p.id) === cleanJid(sock.user.id));
  const senderAdmin = Boolean(senderData?.admin);
  const botAdmin = Boolean(botData?.admin);

  const requireAdmin = async () => {
    if (!senderAdmin) throw new Error('Admin only.');
    if (!botAdmin) throw new Error('Make bot admin first.');
  };

  if (command === 'count') return reply(`Members: ${metadata.participants.length}`);
  if (command === 'members') {
    const list = metadata.participants.map((p, i) => `${i + 1}. ${p.id.split('@')[0]}`);
    return reply(`MEMBERS (${list.length})\n\n${list.join('\n')}`);
  }
  if (command === 'groupinfo') {
    const admins = metadata.participants.filter(p => p.admin).length;
    return reply(`Name: ${metadata.subject}\nMembers: ${metadata.participants.length}\nAdmins: ${admins}\nDesc:\n${metadata.desc || 'Not set'}`);
  }
  if (command === 'desc') return reply(metadata.desc || 'No desc.');
  if (command === 'rules') return reply('RULES\n\n' + settings.rules);
  if (command === 'admins') {
    const admins = metadata.participants.filter(p => p.admin);
    return sock.sendMessage(jid, { text: 'ADMINS\n\n' + admins.map(p => `@${p.id.split('@')[0]}`).join('\n'), mentions: admins.map(p => p.id) });
  }

  if (command === 'add') {
    await requireAdmin();
    const num = args.replace(/\D/g, '');
    if (num.length < 7) return reply('Usage: .add 2348012345678');
    const res = await sock.groupParticipantsUpdate(jid, [`${num}@s.whatsapp.net`], 'add');
    return reply('Result:\n' + JSON.stringify(res));
  }

  if (['kick', 'promote', 'demote'].includes(command)) {
    await requireAdmin();
    const targets = getTargets(msg, args);
    if (!targets.length) return reply(`Usage: .${command} @user`);
    const action = { kick: 'remove', promote: 'promote', demote: 'demote' }[command];
    await sock.groupParticipantsUpdate(jid, targets, action);
    return reply(`${command.toUpperCase()} processed.`);
  }

  if (['mute', 'unmute'].includes(command)) {
    await requireAdmin();
    await sock.groupSettingUpdate(jid, command === 'mute' ? 'announcement' : 'not_announcement');
    return reply(command === 'mute' ? 'Muted.' : 'Unmuted.');
  }

  if (['tagall', 'hidetag'].includes(command)) {
    await requireAdmin();
    const mentions = metadata.participants.map(p => p.id);
    return sock.sendMessage(jid, { text: `ANNOUNCEMENT\n\n${mentions.map(m => `@${m.split('@')[0]}`).join('\n')}`, mentions });
  }

  if (command === 'subject') {
    await requireAdmin();
    if (!args) return reply('Usage: .subject New name');
    await sock.groupUpdateSubject(jid, args);
    return reply('Name updated.');
  }

  if (command === 'gcstatus') {
    await requireAdmin();
    if (!args) return reply('Usage: .gcstatus New desc');
    await sock.groupUpdateDescription(jid, args);
    return reply('Desc updated.');
  }

  if (command === 'link') {
    await requireAdmin();
    const code = await sock.groupInviteCode(jid);
    return reply('https://chat.whatsapp.com/' + code);
  }

  if (command === 'revoke') {
    await requireAdmin();
    await sock.groupRevokeInvite(jid);
    return reply('Link reset.');
  }

  if (command === 'group') {
    await requireAdmin();
    if (args === 'close') { await sock.groupSettingUpdate(jid, 'locked'); return reply('Closed.'); }
    if (args === 'open') { await sock.groupSettingUpdate(jid, 'unlocked'); return reply('Opened.'); }
    return reply('Usage: .group open/close');
  }

  if (command === 'setrules') {
    await requireAdmin();
    if (!args) return reply('Usage: .setrules Rule 1');
    settings.rules = args;
    return reply('Rules updated.');
  }

  if (command === 'warn') {
    await requireAdmin();
    const target = getTargets(msg, args)[0];
    if (!target) return reply('Mention a member.');
    const count = addWarning(jid, target);
    return reply(`⚠️ WARNING\nMember: ${getNumber(target)}\nWarnings: ${count}/3`);
  }

  if (command === 'warnings') {
    const target = getTargets(msg, args)[0] || sender;
    return reply(`Member: ${getNumber(target)}\nWarnings: ${getWarnings(jid, target)}/3`);
  }

  if (command === 'resetwarn') {
    await requireAdmin();
    const target = getTargets(msg, args)[0];
    if (!target) return reply('Mention a member.');
    resetWarnings(jid, target);
    return reply('Warnings reset.');
  }

  if (command === 'antilink') {
    await requireAdmin();
    if (args === 'on') { settings.antilink = true; return reply('Anti-link ON.'); }
    if (args === 'off') { settings.antilink = false; return reply('Anti-link OFF.'); }
    return reply('Usage: .antilink on/off');
  }

  if (command === 'antispam') {
    await requireAdmin();
    if (args === 'on') { settings.antispam = true; return reply('Anti-spam ON.'); }
    if (args === 'off') { settings.antispam = false; return reply('Anti-spam OFF.'); }
    return reply('Usage: .antispam on/off');
  }

  if (command === 'delete') {
    await requireAdmin();
    const quoted = msg.message?.extendedTextMessage?.contextInfo?.stanzaId;
    const participant = msg.message?.extendedTextMessage?.contextInfo?.participant;
    if (!quoted || !participant) return reply('Reply to a message with .delete');
    await sock.sendMessage(jid, { delete: { remoteJid: jid, fromMe: false, id: quoted, participant } });
    return;
  }
}

async function moderateMessage(sock, msg) {
  const jid = msg.key.remoteJid;
  if (!jid?.endsWith('@g.us')) return;
  if (!msg.message || msg.key.fromMe) return;

  const sender = msg.key.participant || jid;
  const text = getText(msg);
  const settings = getSettings(jid);
  const metadata = await sock.groupMetadata(jid);

  const senderData = metadata.participants.find(p => cleanJid(p.id) === cleanJid(sender));
  const botData = metadata.participants.find(p => cleanJid(p.id) === cleanJid(sock.user.id));

  if (senderData?.admin || cleanJid(sender) === cleanJid(sock.user.id)) return;
  if (!botData?.admin) return;

  if (settings.antilink && /(?:https?:\/\/|www\.|chat\.whatsapp\.com\/)/i.test(text)) {
    await sock.sendMessage(jid, { delete: msg.key });
    return sock.sendMessage(jid, { text: `Link removed.` });
  }

  if (settings.antispam) {
    const key = `${jid}:${cleanJid(sender)}`;
    const now = Date.now();
    const previous = spamTracker.get(key) || [];
    const recent = previous.filter(t => now - t < 5000);
    recent.push(now);
    spamTracker.set(key, recent);

    if (recent.length >= 5) {
      await sock.sendMessage(jid, { delete: msg.key });
      spamTracker.set(key, []);
      await sock.sendMessage(jid, { text: 'Slow down.' });
    }
  }
}

async function startBot() {
  try {
    const { state, saveCreds } = await useMultiFileAuthState('./auth_info');
    const sock = makeWASocket({
      auth: state,
      logger: pino({ level: 'silent' }),
      browser: ['WA TOOL BOT', 'Chrome', '3.0.0'],
      markOnlineOnConnect: false,
      syncFullHistory: false
    });

    currentSocket = sock;
    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async update => {
      const { connection, lastDisconnect } = update;
      if (connection === 'connecting') console.log('Connecting...');
      
      if (connection === 'open') {
        pairingRequested = false;
        console.log('================================');
        console.log('WA TOOL BOT CONNECTED!');
        console.log('================================');
      }

      if (!state.creds.registered && PHONE_NUMBER && !pairingRequested) {
        pairingRequested = true;
        try {
          // Wait 3 seconds before requesting to ensure socket is fully initialized
          await sleep(3000); 
          const code = await sock.requestPairingCode(PHONE_NUMBER.replace(/\D/g, ''));
          console.log('YOUR PAIRING CODE:', code);
        } catch (err) {
          pairingRequested = false;
          console.error('Pairing error:', err.message);
        }
      }

      if (connection === 'close') {
        currentSocket = null;
        const status = lastDisconnect?.error?.output?.statusCode;
        if (status === DisconnectReason.loggedOut) {
          console.log('Logged out.');
          process.exit(1);
        }
        console.log('Reconnecting in 5s...');
        pairingRequested = false;
        if (!reconnectTimer) {
          reconnectTimer = setTimeout(() => { reconnectTimer = null; startBot(); }, 5000);
        }
      }
    });

    sock.ev.on('messages.upsert', async ({ messages }) => {
      for (const msg of messages) {
        try {
          if (!msg.message || msg.key.fromMe) continue;
          await moderateMessage(sock, msg);
          await handleCommand(sock, msg);
        } catch (error) {
          console.error('ERR:', error.message);
        }
      }
    });
  } catch (error) {
    console.error('START ERR:', error);
    if (!reconnectTimer) {
      reconnectTimer = setTimeout(() => { reconnectTimer = null; startBot(); }, 5000);
    }
  }
}

if (process.env.PORT) {
  http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('WA TOOL BOT is running!');
  }).listen(Number(process.env.PORT), '0.0.0.0', () => {
    console.log('Health server started.');
  });
}

if (!PHONE_NUMBER) console.log('WARNING: PHONE_NUMBER missing.');
if (!OWNER_NUMBER) console.log('WARNING: OWNER_NUMBER missing.');

console.log('Starting WA TOOL BOT V3...');
startBot().catch(console.error);
