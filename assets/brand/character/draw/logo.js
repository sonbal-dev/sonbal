// The logo: the whole tile is the helper's laughing face. A 120 x 120 box, drawn past its edges.
const LOGO = { fur: "#A8734F", furDark: "#94613F", furLight: "#B98460", scarf: "#E2614A", scarfDark: "#C64C38", scarfLight: "#EE7C63", bill: "#FFB03B", billDark: "#F09A28", billLight: "#FFC868", line: "#3A2822", dot: "#FFF6E4", blush: "#E8836F" };
const LOGO_BAND = "M-10 -10H130V45C110 36.500 86 33 60 33S10 36.500 -10 45Z";
const LOGO_BILL = "M60 61.500C67 61.500 71.500 65.500 79 67C93 69.500 99.500 75.500 95.500 82.500C91 90.500 76 95 60 95S29 90.500 24.500 82.500C20.500 75.500 27 69.500 41 67C48.500 65.500 53 61.500 60 61.500Z";
function logoFace({ both, brush, layer }, lineScale = 1) {
  const put = (c, d, a = 1) => layer((x) => { x.globalAlpha = a; x.fillStyle = c; x.fill(new Path2D(d)); });
  const clip = (d, f) => layer((x) => { x.save(); x.clip(new Path2D(d)); f(x); x.restore(); });
  const oval = (x, c, a, b, rx, ry, r = 0) => { x.fillStyle = c; x.beginPath(); x.ellipse(a, b, rx, ry, r, 0, 7); x.fill(); };
  put(LOGO.fur, "M-10 -10H130V130H-10Z");
  put(LOGO.furDark, "M-10 104C14 117 38 121 60 121S106 117 130 104V130H-10Z", .55);                 // under the chin
  put(LOGO.furDark, "M-10 43C10 35 34 31 60 31S110 35 130 43V50C110 41.500 86 38.500 60 38.500S10 41.500 -10 50Z", .75);   // the band's shade
  put(LOGO.scarf, LOGO_BAND);
  clip(LOGO_BAND, (x) => { x.fillStyle = LOGO.scarfDark; x.globalAlpha = .7; x.fill(new Path2D("M-10 38C10 29.500 34 26.500 60 26.500S110 29.500 130 38V50H-10Z")); x.globalAlpha = 1;
    for (const [a, b] of [[13, 23.500], [31, 12], [50, 22], [66, 10.500]]) oval(x, LOGO.dot, a, b, 3.700, 3.700); });
  layer((x) => { x.strokeStyle = LOGO.line; x.lineWidth = 3.400 * lineScale; x.stroke(new Path2D("M-6 44C12 36.500 36 33 60 33S108 36.500 126 44")); });
  // the knot, on the band's right
  both("M88 19C84 11 86 3.500 92 3C99 3 101 11 97 20Z", LOGO.scarfLight, 1.300); both("M92 21C100 14.500 109 15 111.500 21C113 28 104 32 93 27Z", LOGO.scarfLight, 1.300);
  brush("M91.500 15C91 11.500 91.500 9 92.500 7.500", .8); brush("M99 22.500C102.500 21 105 21 107 21.500", .8);
  both("M88 15.500C92.500 15.500 95.500 18.500 95.500 22.500S92.500 29.500 88 29.500S80.500 26.500 80.500 22.500S83.500 15.500 88 15.500Z", LOGO.scarf, 1.300);
  layer((x) => { x.globalAlpha = .8; oval(x, LOGO.blush, 14, 79, 8.500, 5.600); oval(x, LOGO.blush, 106, 79, 8.500, 5.600); });
  const eye = (a) => layer((x) => { oval(x, LOGO.line, a, 58.500, 6.300, 8); oval(x, "#fff", a + 2, 55, 2.500, 2.900); oval(x, "#fff", a - 2.100, 62.300, 1.100, 1.200); });
  eye(29); eye(91);
  { const J = "M33 82C35 101 47 107.500 60 107.500S85 101 87 82Z"; both(J, LOGO.billDark, 1.350); clip("M40 82C42 96 50 101.500 60 101.500S78 96 80 82Z", (x) => { x.fillStyle = "#7A2F2A"; x.fillRect(0, 0, 130, 130); oval(x, LOGO.scarfLight, 60, 101, 12, 7.500); }); }
  layer((x) => { x.fillStyle = LOGO.bill; x.fill(new Path2D(LOGO_BILL)); });
  clip(LOGO_BILL, (x) => { x.fillStyle = LOGO.billDark; x.fill(new Path2D("M20 79C36 91 84 91 100 79V100H20Z")); x.globalAlpha = .9; oval(x, LOGO.billLight, 60, 69.500, 13, 3.600); });
  layer((x) => { x.strokeStyle = LOGO.line; x.lineJoin = "round"; x.lineWidth = 3.500 * lineScale; x.stroke(new Path2D(LOGO_BILL)); });
  brush("M54.500 70.500V72M65.500 70.500V72", 1.500);
}
/** The logo at 32 px and less: the same face in few, larger, plain shapes. */
function logoSmall(n) {
  const t = document.createElement("canvas"); t.width = t.height = n; const x = t.getContext("2d"), big = n >= 24; x.scale(n / 32, n / 32);
  const oval = (c, a, b, rx, ry) => { x.fillStyle = c; x.beginPath(); x.ellipse(a, b, rx, ry, 0, 0, 7); x.fill(); };
  x.beginPath(); x.roundRect(0, 0, 32, 32, 7.3); x.clip(); x.fillStyle = LOGO.fur; x.fillRect(0, 0, 32, 32);
  x.fillStyle = LOGO.scarf; x.fillRect(0, 0, 32, 8); x.fillStyle = LOGO.line; x.fillRect(0, 8, 32, big ? 1.5 : 2);
  if (big) for (const [a, b] of [[6, 5], [13, 3], [20, 5], [27, 3]]) oval(LOGO.dot, a, b, 1.2, 1.2);
  if (big) for (const a of [7, 25]) { oval(LOGO.line, a, 14, 2, 2.5); x.fillStyle = "#fff"; x.fillRect(a, 12, 1, 1); }
  else { x.fillStyle = LOGO.line; for (const a of [6, 22]) x.fillRect(a, 12, 4, 4); }   // whole pixels at 16
  oval(LOGO.line, 16, 25.4, 6, 5.2); oval(LOGO.scarfLight, 16, 27, 4.2, 2.3);   // the open mouth under the bill
  oval(LOGO.line, 16, 22, 9.4, 4.2); oval(LOGO.bill, 16, 21.9, 8.1, 3);
  return t;
}
