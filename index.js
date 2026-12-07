
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason
} from '@whiskeysockets/baileys';

import pino from 'pino';
import http from 'node:http';

const PHONE_NUMBER = process.env.PHONE_NUMBER;
const OWNER_NUMBER = (process.env.OWNER_NUMBER || '').replace(/\D/g, '');
const PREFIX = '.';

let pairingRequested = false;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const getText = msg => {
  const m = msg.message || {};
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    ''
  ).trim();
};

const cleanJid = jid => (jid || '').split(':')[0];

function getSender(msg) {
  return msg.key.participant || msg.key.remoteJid;
}

function getTargets(msg, args) {
  const context = msg.message?.extendedTextMessage?.contextInfo;
  const mentioned = context?.mentionedJid || [];

  if (mentioned.length) return mentioned;

  if (context?.participant) return [context.participant];

  const number = args.replace(/\D/g, '');

  if (number.length >= 7) {
    return [`${number}@s.whatsapp.net`];
  }

  return [];
}

async function getGroup(sock, jid) {
  if (!jid.endsWith('@g.us')) {
    throw new Error('This command only works in groups.');
  }

  return await sock.groupMetadata(jid);
}

async function isAdmin(sock, jid, sender) {
  const metadata = await getGroup(sock, jid);

  const participant = metadata.participants.find(
    p => cleanJid(p.id) === cleanJid(sender)
  );

  return Boolean(
    participant?.admin === 'admin' ||
    participant?.admin === 'superadmin'
  );
}

async function requireAdmin(sock, jid, sender) {
  if (!(await isAdmin(sock, jid, sender))) {
    throw new Error('Only group admins can use this command.');
  }

  const metadata = await getGroup(sock, jid);

  const bot = metadata.participants.find(
    p => cleanJid(p.id) === cleanJid(sock.user.id)
  );

  if (!bot?.admin) {
    throw new Error('Please make the bot an admin first.');
  }
}

async function startBot() {
  const { state, saveCreds } =
    await useMultiFileAuthState('./auth_info');

  const sock = makeWASocket({
    auth: state,
    logger: pino({ level: 'silent' }),
    browser: ['WA Tool Bot', 'Chrome', '1.0.0'],
    markOnlineOnConnect: false,
    syncFullHistory: false
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async update => {
    const { connection, lastDisconnect } = update;

    if (connection === 'open') {
      pairingRequested = false;
      console.log('WA TOOL BOT CONNECTED!');
    }

    if (
      !state.creds.registered &&
      PHONE_NUMBER &&
      !pairingRequested
    ) {
      pairingRequested = true;

      try {
        const code = await sock.requestPairingCode(
          PHONE_NUMBER.replace(/\D/g, '')
        );

        console.log('PAIRING CODE:', code);
      } catch (error) {
        pairingRequested = false;
        console.error('Pairing error:', error.message);
      }
    }

    if (connection === 'close') {
      const status = lastDisconnect?.error?.output?.statusCode;

      if (status === DisconnectReason.loggedOut) {
        console.log('WhatsApp logged out.');
        process.exit(1);
      }

      console.log('Reconnecting...');
      pairingRequested = false;
      await sleep(3000);
      startBot();
    }
  });

  sock.ev.on('messages.upsert', async ({ messages }) => {
    for (const msg of messages) {
      try {
        if (!msg.message || msg.key.fromMe) continue;

        const jid = msg.key.remoteJid;

        if (!jid || jid === 'status@broadcast') continue;

        const text = getText(msg);

        if (!text.startsWith(PREFIX)) continue;

        const sender = getSender(msg);
        const parts = text.slice(1).trim().split(/\s+/);
        const command = (parts.shift() || '').toLowerCase();
        const args = parts.join(' ');

        const reply = async text =>
          sock.sendMessage(jid, { text }, { quoted: msg });

        console.log(`Command: ${command}`);

        // GENERAL COMMANDS

        if (command === 'menu' || command === 'help') {
          await reply(
`╭━━━〔 WA TOOL BOT 〕━━━╮

 GENERAL
┃ .menu
┃ .ping
┃ .time
┃ .info
┃ .joke
┃ .dice
┃ .flip
┃ .echo <text>

 GROUP MANAGEMENT
┃ .add <number>
┃ .kick @user
┃ .promote @user
┃ .demote @user
┃ .mute
┃ .unmute
┃ .tagall
┃ .hidetag
┃ .admins

 GROUP SETTINGS
┃ .subject <name>
┃ .gcstatus <description>
┃ .desc
┃ .link
┃ .revoke
┃ .group open
┃ .group close

 PROFILE
┃ .setbio <text>

╰━━━━━━━━━━━━━━━━━━━━╯`
          );
        }

        else if (command === 'ping') {
          await reply('Pong! Bot is online.');
        }

        else if (command === 'time') {
          await reply(new Date().toLocaleString());
        }

        else if (command === 'info') {
          await reply(
            'WA TOOL BOT\nVersion: 2.0\nPlatform: WhatsApp\nStatus: Online'
          );
        }

        else if (command === 'echo') {
          await reply(args || 'Usage: .echo hello');
        }

        else if (command === 'joke') {
          const jokes = [
            'Why do programmers prefer dark mode? Because light attracts bugs.',
            'Why did the computer go to the doctor? It had a virus.',
            'There are 10 types of people: binary and non-binary.'
          ];

          await reply(jokes[Math.floor(Math.random() * jokes.length)]);
        }

        else if (command === 'dice') {
          await reply('🎲 You rolled: ' + (1 + Math.floor(Math.random() * 6)));
        }

        else if (command === 'flip') {
          await reply(Math.random() < 0.5 ? 'Heads!' : 'Tails!');
        }

        // PROFILE COMMAND

        else if (command === 'setbio') {
          const senderNumber = sender.split('@')[0].replace(/\D/g, '');

          if (!OWNER_NUMBER || senderNumber !== OWNER_NUMBER) {
            await reply('Only the bot owner can change its bio.');
            continue;
          }

          if (!args) {
            await reply('Usage: .setbio Your new bio');
            continue;
          }

          await sock.updateProfileStatus(args);
          await reply('Bot profile bio updated!');
        }

        // GROUP COMMANDS

        else if ([
          'add', 'kick', 'promote', 'demote',
          'mute', 'unmute', 'tagall', 'hidetag',
          'admins', 'subject', 'gcstatus',
          'desc', 'link', 'revoke', 'group'
        ].includes(command)) {

          if (!jid.endsWith('@g.us')) {
            await reply('This command only works in groups.');
            continue;
          }

          const metadata = await getGroup(sock, jid);

          // ADD MEMBER

          if (command === 'add') {
            await requireAdmin(sock, jid, sender);

            const number = args.replace(/\D/g, '');

            if (number.length < 7) {
              await reply('Usage: .add 2348012345678');
              continue;
            }

            await sock.groupParticipantsUpdate(
              jid,
              [`${number}@s.whatsapp.net`],
              'add'
            );

            await reply('Add request processed. WhatsApp may require the person to accept an invitation.');
          }

          // REMOVE MEMBER

          else if (command === 'kick') {
            await requireAdmin(sock, jid, sender);

            const targets = getTargets(msg, args);

            if (!targets.length) {
              await reply('Mention or reply to the member. Usage: .kick @user');
              continue;
            }

            await sock.groupParticipantsUpdate(jid, targets, 'remove');
            await reply('Member removal request processed.');
          }

          // PROMOTE MEMBER

          else if (command === 'promote') {
            await requireAdmin(sock, jid, sender);

            const targets = getTargets(msg, args);

            if (!targets.length) {
              await reply('Usage: .promote @user');
              continue;
            }

            await sock.groupParticipantsUpdate(jid, targets, 'promote');
            await reply('Promotion request processed.');
          }

          // DEMOTE ADMIN

          else if (command === 'demote') {
            await requireAdmin(sock, jid, sender);

            const targets = getTargets(msg, args);

            if (!targets.length) {
              await reply('Usage: .demote @user');
              continue;
            }

            await sock.groupParticipantsUpdate(jid, targets, 'demote');
            await reply('Demotion request processed.');
          }

          // MUTE GROUP

          else if (command === 'mute') {
            await requireAdmin(sock, jid, sender);

            await sock.groupSettingUpdate(jid, 'announcement');

            await reply('Group muted: only admins can send messages.');
          }

          // UNMUTE GROUP

          else if (command === 'unmute') {
            await requireAdmin(sock, jid, sender);

            await sock.groupSettingUpdate(jid, 'not_announcement');

            await reply('Group unmuted: everyone can send messages.');
          }

          // TAG ALL

          else if (command === 'tagall' || command === 'hidetag') {
            await requireAdmin(sock, jid, sender);

            const participants = metadata.participants;
            const mentions = participants.map(p => p.id);

            const title = command === 'tagall'
              ? 'Attention everyone!'
              : 'Group notification';

            const lines = participants.map(
              p => `@${p.id.split('@')[0]}`
            );

            await sock.sendMessage(jid, {
              text: `${title}\n\n${lines.join('\n')}`,
              mentions
            });
          }

          // LIST ADMINS

          else if (command === 'admins') {
            const admins = metadata.participants.filter(p => p.admin);

            const mentions = admins.map(p => p.id);

            const list = admins.map(
              p => `@${p.id.split('@')[0]}`
            );

            await sock.sendMessage(jid, {
              text: 'GROUP ADMINS\n\n' + list.join('\n'),
              mentions
            });
          }

          // CHANGE GROUP NAME

          else if (command === 'subject') {
            await requireAdmin(sock, jid, sender);

            if (!args) {
              await reply('Usage: .subject New group name');
              continue;
            }

            await sock.groupUpdateSubject(jid, args);
            await reply('Group name updated.');
          }

          // CHANGE GROUP DESCRIPTION

          else if (command === 'gcstatus') {
            await requireAdmin(sock, jid, sender);

            if (!args) {
              await reply('Usage: .gcstatus New group description');
              continue;
            }

            await sock.groupUpdateDescription(jid, args);
            await reply('Group description updated.');
          }

          // SHOW DESCRIPTION

          else if (command === 'desc') {
            await reply(metadata.desc || 'No group description set.');
          }

          // GROUP INVITE LINK

          else if (command === 'link') {
            await requireAdmin(sock, jid, sender);

            const code = await sock.groupInviteCode(jid);

            await reply(
              'Group invite link:\nhttps://chat.whatsapp.com/' + code
            );
          }

          // RESET INVITE LINK

          else if (command === 'revoke') {
            await requireAdmin(sock, jid, sender);

            await sock.groupRevokeInvite(jid);

            await reply('Group invite link has been reset.');
          }

          // GROUP SETTINGS

          else if (command === 'group') {
            await requireAdmin(sock, jid, sender);

            if (args === 'close') {
              await sock.groupSettingUpdate(jid, 'locked');
              await reply('Group editing restricted to admins.');
            }

            else if (args === 'open') {
              await sock.groupSettingUpdate(jid, 'unlocked');
              await reply('Group editing opened to members.');
            }

            else {
              await reply('Usage:\n.group open\n.group close');
            }
          }
        }

      } catch (error) {
        console.error('Command error:', error);

        await sock.sendMessage(
          msg.key.remoteJid,
          { text: 'Command failed: ' + error.message },
          { quoted: msg }
        ).catch(() => {});
      }
    }
  });
}

if (process.env.PORT) {
  http.createServer((req, res) => {
    res.end('WA Tool Bot is running');
  }).listen(Number(process.env.PORT), '0.0.0.0');
}

startBot().catch(console.error);
