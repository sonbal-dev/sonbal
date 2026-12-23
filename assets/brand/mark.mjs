// The mark: a small helper with hands and feet that carries a browser window bigger than itself. Drawn in a 64 x 64 box.
// One drawing for every size and place, down to the 16-pixel tab icon: same body, arms, eyes, window and colours.
// Everything that shows it (icons, the pages, the README pictures) takes it from here.
// Flat colours only: it must hold without a gradient.
// A mint ground and one deep teal for everything around the helper, so the coral helper is what one sees first.
export const CORAL = "#FF4A28", DEEP = "#04333A", MIST = "#CDF3EC", EYE = "#262626";
/** The colours of what it carries. */
export const SUN = "#FFC400", SKY = "#1FCFC0", POP = "#00958C";

const box = (x, y, w, h, r) => `M${x + r} ${y}H${x + w - r}A${r} ${r} 0 0 1 ${x + w} ${y + r}V${y + h - r}A${r} ${r} 0 0 1 ${x + w - r} ${y + h}H${x + r}A${r} ${r} 0 0 1 ${x} ${y + h - r}V${y + r}A${r} ${r} 0 0 1 ${x + r} ${y}Z`;
const BODY = box(12.5, 28.5, 39, 25.5, 12.5);
const EYES = box(22.8, 35, 5.4, 11, 2.7) + box(35.8, 35, 5.4, 11, 2.7);
const LIMBS = "M17 43.500C11 43 9.500 38 9.500 29.500M47 43.500C53 43 54.500 38 54.500 29.500M25 50V58.500H21.500M39 50V58.500H42.500";

/** The helper alone, its hands up under whatever it carries. `eyes`: a class for the eyes, so a picture can make them blink. */
export const helper = (eyes) =>
  `<path fill="none" stroke="${CORAL}" stroke-width="7" stroke-linecap="round" stroke-linejoin="round" d="${LIMBS}"/><path fill="${CORAL}" d="${BODY}"/><path${eyes ? ` class="${eyes}"` : ""} fill="${EYE}" d="${EYES}"/>`;

/** The whole mark: the helper and the window it carries. */
export const mark = () =>
  `<path fill="${DEEP}" d="${box(3, 1, 58, 25, 5.5)}"/><path fill="#FFFDF9" d="${box(6.5, 8.5, 51, 14, 2.5)}"/>`
  + [SKY, SUN, "#FFFDF9"].map((c, i) => `<circle cx="${9 + i * 4.2}" cy="4.800" r="1.400" fill="${c}"/>`).join("")
  + `<path fill="${SKY}" d="${box(9.5, 11, 15, 9, 1.6)}"/><path fill="${DEEP}" d="${box(28.5, 11, 25, 3, 1.5)}"/><path fill="${POP}" d="${box(28.5, 16.4, 14, 3.6, 1.8)}"/>`
  + helper();

/** The app icon: the mark on the mint tile. `scale`: its share of the tile; `radius` 0 where the system rounds the icon itself. */
export const icon = ({ scale = 0.8, radius = 15 } = {}) => {
  const at = +(32 - 32 * scale).toFixed(2);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64"${radius ? ` rx="${radius}"` : ""} fill="${MIST}"/><g transform="translate(${at} ${at}) scale(${scale})">${mark()}</g></svg>`;
};
