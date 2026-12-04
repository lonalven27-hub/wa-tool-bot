import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason
} from '@whiskeysockets/baileys';

import pino from 'pino';
import path from 'path';

const activeSessions = new Map();

const delay = (ms) =>
  new Promise(resolve => setTimeout(resolve, ms));

async function sendTelegram(bot, chatId, message) {
  try {
    await bot.sendMessage(chatId, message);
  } catch (error) {
    console.error('Telegram notification error:', error.message);
  }
}

function formatPairingCode(code) {
  return code?.match(/.{1,4}/g)?.join('-') || code;
}

async function startPairing(phoneNumber, chatId, bot) {
  // Validate phone number
  const number = String(phoneNumber).replace(/\D/g, '');

  if (!/^\d{8,15}$/.test(number)) {
    await sendTelegram(
      bot,
      chatId,
      '❌ Invalid phone number. Include your country code and use digits only.'
    );
    return;
  }

  // Prevent duplicate connections
  if (activeSessions.has(number)) {
    await sendTelegram(
      bot,
      chatId,
      '⏳ A connection or pairing request for this number is already running.'
    );
    return;
  }

  const sessionPath = path.join(
    process.cwd(),
    'sessions',
    number
  );

  let state;
  let saveCreds;

  try {
    const auth = await useMultiFileAuthState(sessionPath);
    state = auth.state;
    saveCreds = auth.saveCreds;
  } catch (error) {
    console.error('Session loading error:', error);

    await sendTelegram(
      bot,
      chatId,
      '❌ Could not load your session. Please try again.'
    );
    return;
  }

  const session = {
    socket: null,
    stopped: false,
    reconnectTimer: null,
    connecting: false
  };

  activeSessions.set(number, session);

  async function connect() {
    if (session.stopped || session.connecting) return;

    session.connecting = true;

    let sock;

    try {
      sock = makeWASocket({
        auth: state,
        logger: pino({ level: 'silent' }),
        printQRInTerminal: false,
        browser: ['LONER-WA', 'Chrome', '1.0.0'],
        syncFullHistory: false,
        markOnlineOnConnect: false,
        connectTimeoutMs: 60000,
        defaultQueryTimeoutMs: 60000,
        keepAliveIntervalMs: 10000
      });

      session.socket = sock;

      let pairingRequested = false;
      let opened = false;

      sock.ev.on('creds.update', async () => {
        try {
          await saveCreds();
        } catch (error) {
          console.error('Credential saving error:', error);
        }
      });

      sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect } = update;

        // Request pairing code when connecting
        if (
          connection === 'connecting' &&
          !state.creds.registered &&
          !pairingRequested
        ) {
          pairingRequested = true;

          await delay(1500);

          if (
            session.stopped ||
            session.socket !== sock ||
            state.creds.registered
          ) return;

          try {
            const code = await sock.requestPairingCode(number);

            await sendTelegram(
              bot,
              chatId,
              `🔐 YOUR WHATSAPP PAIRING CODE\n\n` +
              `${formatPairingCode(code)}\n\n` +
              `Open WhatsApp on your phone:\n` +
              `Settings → Linked Devices → Link a Device → Link with phone number.\n\n` +
              `Enter the code above.\n\n` +
              `⚠️ Never share this code with anyone.`
            );

          } catch (error) {
            console.error('Pairing error:', error);

            await sendTelegram(
              bot,
              chatId,
              '❌ Pairing code generation failed. Please try again later.'
            );
          }
        }

        // Successfully connected
        if (connection === 'open' && !opened) {
          opened = true;

          await sendTelegram(
            bot,
            chatId,
            `✅ WhatsApp Connected Successfully!\n\n` +
            `Number: ${number}\n` +
            `Status: Connected\n` +
            `Session: Saved`
          );
        }

        // Connection closed
        if (connection === 'close') {
          const statusCode =
            lastDisconnect?.error?.output?.statusCode;

          console.log(
            `WhatsApp connection closed: ${number}`,
            statusCode
          );

          if (session.socket === sock) {
            session.socket = null;
          }

          session.connecting = false;

          // User logged out
          if (statusCode === DisconnectReason.loggedOut) {
            session.stopped = true;
            activeSessions.delete(number);

            await sendTelegram(
              bot,
              chatId,
              '❌ WhatsApp logged out. Send /pair to connect again.'
            );

            return;
          }

          // Restart required or temporary disconnection
          if (!session.stopped && !session.reconnectTimer) {
            const waitTime =
              statusCode === DisconnectReason.restartRequired
                ? 500
                : 3000;

            session.reconnectTimer = setTimeout(async () => {
              session.reconnectTimer = null;

              if (!session.stopped) {
                await connect();
              }
            }, waitTime);
          }
        }
      });

      session.connecting = false;

    } catch (error) {
      session.connecting = false;

      console.error('Socket creation error:', error);

      if (!session.stopped && !session.reconnectTimer) {
        session.reconnectTimer = setTimeout(async () => {
          session.reconnectTimer = null;
          await connect();
        }, 5000);
      }
    }
  }

  try {
    await sendTelegram(
      bot,
      chatId,
      '⏳ Starting WhatsApp pairing...'
    );

    await connect();

  } catch (error) {
    console.error('Start pairing error:', error);

    session.stopped = true;
    activeSessions.delete(number);

    await sendTelegram(
      bot,
      chatId,
      '❌ Could not start WhatsApp pairing.'
    );
  }
}

export { startPairing };
    
