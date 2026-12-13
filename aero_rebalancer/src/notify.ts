export interface Notifier {
  log(message: string): void;
  warn(message: string): void;
  /** Logs and, if configured, sends the message to Telegram. */
  notify(message: string): Promise<void>;
}

function timestamp(): string {
  return new Date().toLocaleString('de-DE', { hour12: false });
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
      try {
        const response = await fetch(`https://api.telegram.org/bot${telegramToken}/sendMessage`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ chat_id: telegramChatId, text: `Aero-Bot: ${message}`, disable_web_page_preview: true }),
          signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok) warn(`Telegram-Nachricht fehlgeschlagen (HTTP ${response.status}).`);
      } catch (error) {
        warn(`Telegram nicht erreichbar: ${(error as Error).message}`);
      }
    },
  };
}
