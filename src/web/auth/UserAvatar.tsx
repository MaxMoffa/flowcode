import { avatarHue, initials } from "./authApi";

/** Round avatar with the person's initials, tinted by a hue taken from their username (stable across themes). */
export function UserAvatar({ name, display, size = 22 }: { name: string; display: string; size?: number }) {
  return (
    <span
      className="user-avatar"
      aria-hidden="true"
      style={{ width: size, height: size, fontSize: Math.round(size * 0.42), background: `hsl(${avatarHue(name)} 45% 55% / 0.32)` }}
    >
      {initials(display || name)}
    </span>
  );
}
