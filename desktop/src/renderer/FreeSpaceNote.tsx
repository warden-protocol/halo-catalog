import type { GetTarget } from "../shared/api.js";
import { useFreeSpace } from "./targets.js";
import { formatBytes, thisDevice } from "./ui.js";

/** Beside a Download button: the room left where it would land, in red when it won't fit. */
export function FreeSpaceNote({ target, need }: { target: GetTarget; need: number | null }) {
  const space = useFreeSpace(target);
  if (!space) return null;
  const short = need !== null && need > space.free;
  const text = `${formatBytes(space.free)} free on ${space.volume ?? thisDevice}`;
  return (
    <span className={`small ${short ? "err" : "muted"}`} data-free-space={space.free}>
      {short ? `Not enough space: ${text}` : text}
    </span>
  );
}
