/** "2h 14m", "3d 9h", "12m": minutos arredondados para cima antes de separar em dias/horas (nunca "1h 60m"). */
export function countdownText(ms: number, now = Date.now()): string {
  const total = Math.max(1, Math.ceil((ms - now) / 60000));
  const d = Math.floor(total / 1440);
  const h = Math.floor((total % 1440) / 60);
  const m = total % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
  return `${m}m`;
}
