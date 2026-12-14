/** Where the tray panel opens. Kept apart from index.ts so the unit test can load it without Electron. */

type Rect = { x: number; y: number; width: number; height: number };

/**
 * Next to the icon, on the side away from the bar it sits in, kept inside the screen's work area:
 * under it in the Mac menu bar; above it in a Windows taskbar at the bottom (the usual place), and
 * beside it when the taskbar is on the left or right.
 */
export function panelPosition(icon: Rect, area: Rect, size: { width: number; height: number }): { x: number; y: number } {
  const gap = 6;
  const clamp = (v: number, lo: number, hi: number) => Math.round(Math.min(Math.max(v, lo), hi));
  const cx = icon.x + icon.width / 2;
  const cy = icon.y + icon.height / 2;
  const centredX = clamp(cx - size.width / 2, area.x + 8, area.x + area.width - size.width - 8);
  const centredY = clamp(cy - size.height / 2, area.y + 8, area.y + area.height - size.height - 8);
  if (cy >= area.y + area.height) return { x: centredX, y: clamp(icon.y - size.height - gap, area.y + 6, area.y + area.height - size.height - 6) };
  if (cx < area.x) return { x: Math.round(area.x + gap), y: centredY };
  if (cx >= area.x + area.width) return { x: Math.round(area.x + area.width - size.width - gap), y: centredY };
  return { x: centredX, y: Math.round(Math.max(icon.y + icon.height + gap, area.y + 6)) };
}
