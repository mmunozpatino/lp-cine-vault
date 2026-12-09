// The bot's command list for Telegram's menu. The bot of LP Cine Vault 2.0 (agent/simple.js) sets it when it starts.
export const BOT_COMMANDS = [
  { command: 'movie', description: 'Buscar una película' },
  { command: 'series', description: 'Buscar una serie' },
  { command: 'pending', description: 'Ver lo que está pendiente' },
  { command: 'cancel', description: 'Cancelar un pedido y borrar lo que había bajado' },
  { command: 'status', description: 'Ver cómo están los servicios de la PC' },
  { command: 'services', description: 'Apagar o prender los servicios de la PC' },
  { command: 'pause', description: 'Pausar las descargas' },
  { command: 'resume', description: 'Reanudar las descargas' },
  { command: 'info', description: 'Ver la IP local y la de Tailscale de la PC' },
  { command: 'tailscale', description: 'Conectar o desconectar Tailscale' },
  { command: 'help', description: 'Ayuda y créditos' },
];
