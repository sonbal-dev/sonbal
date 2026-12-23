// The mark: a small helper with hands and feet that carries a job bigger than itself. Drawn in a 64 x 64 box.
// Everything that shows it (icons, the pages, the README pictures) takes it from here.
// Flat colours only: it must hold without a gradient.
// Aqua where it must catch the eye (the icon, the first picture), its pale tint where one reads; the helper and what it
// carries stay strong on both.
export const CORAL = "#FF4F2E", DEEP = "#11205A", AQUA = "#8FDAD9", MIST = "#CFEDEB";

const box = (x, y, w, h, r) => `M${x + r} ${y}H${x + w - r}A${r} ${r} 0 0 1 ${x + w} ${y + r}V${y + h - r}A${r} ${r} 0 0 1 ${x + w - r} ${y + h}H${x + r}A${r} ${r} 0 0 1 ${x} ${y + h - r}V${y + r}A${r} ${r} 0 0 1 ${x + r} ${y}Z`;
export const LOAD = box(7, 4, 50, 20, 6.5);
/** The load leans a little: it is heavy, and held. */
export const TILT = "rotate(-5 32 14)";
export const BODY = box(12.5, 28.5, 39, 25.5, 12.5);
export const EYES = box(22.8, 35, 5.4, 11, 2.7) + box(35.8, 35, 5.4, 11, 2.7);
/** The limbs, each a line from the body outwards. */
export const LIMBS = { left: "M17 43.500C11 43 9.500 38 9.500 30.500", right: "M47 43C53.500 42 55 35 55 26.500", legs: "M25 50V58.500H21.500M39 50V58.500H42.500" };

/** The whole figure: the helper in `c`, its load in `load`; the eyes are holes. */
export const mark = (c, load = c) =>
  `<path fill="${load}" transform="${TILT}" d="${LOAD}"/><path fill="${c}" fill-rule="evenodd" d="${BODY}${EYES}"/><path fill="none" stroke="${c}" stroke-width="7" stroke-linecap="round" stroke-linejoin="round" d="${LIMBS.left}${LIMBS.right}${LIMBS.legs}"/>`;

/** For 16 to 24 pixels: the load, the face with larger eyes, the feet. */
export const small = (c, load = c) =>
  `<path fill="${load}" d="${box(2, 3, 60, 19, 6)}"/><path fill="${c}" fill-rule="evenodd" d="${box(7, 26, 50, 28, 12)}${box(19, 33, 8, 13, 4)}${box(37, 33, 8, 13, 4)}"/><path fill="${c}" d="${box(15, 50, 12, 12, 3)}${box(37, 50, 12, 12, 3)}"/>`;

/** The app icon: the figure on the red tile. `scale`: its share of the tile; `radius` 0 where the system rounds the icon itself. */
export const icon = ({ scale = 0.8, radius = 15, tiny = false } = {}) => {
  const at = +(32 - 32 * scale).toFixed(2);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64"${radius ? ` rx="${radius}"` : ""} fill="${AQUA}"/><g transform="translate(${at} ${at}) scale(${scale})">${(tiny ? small : mark)(CORAL, DEEP)}</g></svg>`;
};
