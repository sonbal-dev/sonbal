# The Sonbal character

A mechanic platypus: it works in the water and on land, and it brings a tool to the job. `sheet.png` shows every picture.

| Folder | What is in it |
| --- | --- |
| `main/` | The main picture: a wrench in one hand, a greeting with the other; and the logo |
| `views/` | The same figure from 12 sides: around in steps of 45°, from above and below at an angle, from the top and the bottom |
| `moves/` | wave, wrench, run, coin, cheer, look-back, sit, leave |
| `helpers/` | Five others, each with its own work: detective, guard, chart-runner, coin-pusher, paper-pilot |
| `draw/` | The code that draws all of it |

The pictures are PNG with a clear background. Draw them again with `node assets/brand/character/draw/render.mjs` (needs the installed Chrome).

## What makes it the same character

- A broad head on a smaller body, two separate shapes. No neck.
- Arms are short, and never stretch to reach something: move the thing or the body instead.
- Small round feet. No webs, no fingers.
- An orange bill that smiles with its mouth closed (the logo laughs). From the side it dips in the middle and its end rises a little.
- A red bandana with white dots, knotted on the helper's left. The knot is hidden from its right side.
- A blue jumpsuit: collar, zip, one chest pocket on its left. Nothing more on it.
- A flat brown tail with a crossed pattern, swung to its left.
- A tool goes in front of the hand, with the hand showing on both sides of it.
- Seen from the side, the arms are drawn from the side too.
- The others keep the body, face and bill, and change the hat, the colour of the suit, the thing they hold and what they do.

## Colours

| Part | Colour | Part | Colour |
| --- | --- | --- | --- |
| Line, eyes | `#3A2822` | Fur | `#A87350` |
| Tail | `#7C5039` | Bill, hands, feet | `#FFB13D` |
| Suit | `#5F8FCB` | Collar, cuffs | `#A9C6EA` |
| Bandana | `#E2614A` | Cheeks | `#F08A72` |
| Wrench | `#E4E8EA` | Background | `#FFE9B8` |

## Drawing it anew

`draw/brush.js` holds the brush: lines that swell and thin, colour a little off the line, dry grain. `draw/turn.js` knows where each part stands and draws it from any side; `draw/moves.js` holds the poses. A new pose is an entry there: `yaw` turns the figure (0 front, 90 facing right), `pitch` looks from above or below, `head` turns the head alone, `arms` and `feet` are points of the figure.

`draw/kit.js` holds what the icons and the README pictures are made of; `scripts/icons.mjs` and `scripts/readme-images.mjs` write them. At 32 px and less the logo is `logoSmall`, the same face in few shapes.

The logo (`draw/logo.js`) is a face drawn for it, not a part cut from another picture: it fills the whole tile, laughs with its bill open, and has the knot inside the tile. Every icon and the corner of the README show it.

Look at every new picture enlarged before using it: a line that is missing or runs over an edge does not show at a small size.
