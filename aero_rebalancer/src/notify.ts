import { type PostFn, fetchPost, redact } from './http.ts';

export interface Notifier {
  log(message: string): void;
  warn(message: string): void;
  /** Logs and, if configured, sends the message to Telegram. */
  notify(message: string): Promise<void>;
}

export function timestamp(): string {
  return new Date().toLocaleString('de-DE', { hour12: false });
}

export async function sendTelegram(
  token: string,
  chatId: string,
  text: string,
  warn: (message: string) => void,
  post: PostFn = fetchPost,
): Promise<boolean> {
  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  try {
    const response = await post(url, JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }), 10_000);
    if (response.status >= 200 && response.status < 300) return true;
    warn(`Telegram-Nachricht fehlgeschlagen (HTTP ${response.status}).`);
  } catch (error) {
    warn(`Telegram nicht erreichbar: ${redact((error as Error).message, url)}`);
  }
  return false;
}

export function createNotifier(telegramToken?: string, telegramChatId?: string): Notifier {
  const log = (message: string) => console.log(`[${timestamp()}] ${message}`);
  const warn = (message: string) => console.warn(`[${timestamp()}] ⚠️  ${message}`);
  return {
    log,
    warn,
    async notify(message: string) {
      log(message);
      if (!telegramToken || !telegramChatId) return;
      await sendTelegram(telegramToken, telegramChatId, `Aero-Bot: ${message}`, warn);
    },
  };
}
