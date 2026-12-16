import { registerTelegramCommands } from '../src/telegram.js';

const token = process.env.SPP_TELEGRAM_BOT_TOKEN;
if (!token) {
  console.error('Set SPP_TELEGRAM_BOT_TOKEN before registering Telegram commands.');
  process.exitCode = 1;
} else {
  registerTelegramCommands(token).then(
    () => console.log('Telegram command menu registered.'),
    error => {
      console.error(error instanceof Error ? error.message : 'Telegram command registration failed.');
      process.exitCode = 1;
    },
  );
}
