# The look of Sonbal's pages

Read this before changing a page. The values live in `STYLE` in `src/admin/ui/frame.ts`; `test/admin/look.test.ts` fails when a page uses a size that is not in the tables below.

**Purpose:** a person looks after what their AIs may do and talks with them, on a phone as often as on a PC.
**Direction:** quiet and flat. The content is plain text on a plain ground; only what floats over it is glass. Black marks the one main action, colour means something, spacing does the grouping.

The measures start from Apple's Human Interface Guidelines (44 px targets, few text sizes, glass for controls only). The spacing scale and the corners are ours: Apple publishes none for the web.

## Text

| Use | Size / weight |
|---|---|
| Page title, an amount to approve | 1.75rem / 700 |
| Section title | 1.25rem / 700 |
| Body, controls, names (600) | 1rem |
| Help, times, state | .875rem |
| Menu labels, badges | .75rem |

2rem is for the pairing code only. Korean gets `word-break: keep-all`, no letter spacing, and a line height of 1.6 in posts (1.5 elsewhere).

## Space and corners

- Space: 2, 4, 8, 12, 16, 20, 24, 32, 40, 48, 64, 80 px (written in rem). Put it on the parent (`gap`, `padding`). Inside a group < between groups < between sections.
- Corners: 4 (code), 12 (fields), 16 (what stands on a pane, posts), 24 (panes, dialogs, cards), 99 (buttons). A pane of 24 with 8 inside holds items of 16, so the curves run parallel.

## Controls

- `--ctl`: 40 px for a mouse, 44 for a finger or a narrow window. A button and a field in one row are the same height. `--ctl-s`: 32 and 44, for small buttons inside a post or a header.
- One filled (`.main`) button per view. A list of requests to approve is the exception: each request has its own.
- What cannot be undone takes two presses and is red. Never a dialog in a dialog.

## Glass

`.glass`, `--thick`, `--edge`, `--lift`: the message field, the bar of a room, menus, side panels, the menu of a phone. Never for content. People who ask for less transparency get plain surfaces.

## Layout

- Four places in the menu: a rail on the left, a bar at the bottom below 720 px. Side by side from 1041 px (settings) and 1180 px (chat).
- Chat has one column of at most 52rem. The bar, the posts and the message field share its left and right edge (`--gut`, `--bar`).
- Rows are parted by a line that starts and ends with their text; the ground of a hovered row reaches 12 px further.

## Words

Only what is needed to decide. Each fact once. No `·` between words, no slogans, no labels in capitals. A button names what it does.

## Before it is done

Look at it at 360, 984 (an unfolded phone) and 1280 px and wider, light and dark, with long names and with nothing to show.
