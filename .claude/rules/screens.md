---
paths:
  - "**/*.{html,htm,css,scss,sass,less,styl,vue,svelte,astro,jsx,tsx,mdx,hbs,ejs,pug,njk,liquid,erb,haml,twig,jinja,j2,cshtml,razor,xaml,axaml,storyboard,xib,swift,kt,dart,qml,tscn,uxml,uss}"
  - "**/*.blade.php"
  - "**/res/layout*/*.xml"
---

# Signs of a careless screen

`visual.md` holds how visual work is built and checked; this file holds what a finished screen is checked for.

Check each screen a change adds or edits against this list. A look the maintainer asked for wins over any line of it, and so does a rule of the project's own that disagrees, whichever file holds it.

A screen can be older than a line here. On it, the line covers what the change adds or edits. An older break that the change leaves as it was is work of its own: note it where the project keeps its open work, and copy it onto no other screen.

- Decoration means something: no glow, gradient, blur, or grid or dot pattern that is there only to fill space. A grid people work on, as in a drawing editor, is not decoration.
- The same kind of button, field, card or dialog looks and works the same on every screen.
- No coloured strip along one edge of a card, row or menu entry to set it apart: spacing, tone and type do that.
- Icons come from one set, drawn in one style. An emoji is not an icon, and neither are sparkles that only say "AI": the icon shows what the feature does.
- A photo is a real photo, never a drawing made in code to stand in for one. Until there is one, a plain labelled space holds its place.
- A colour that signals something signals the same thing on every screen, and a text or an icon says it too. A brand colour is not a signal.
- Nothing pretends. No pulsing "live" dot without a live source behind it, and no invented figure, customer, quote or rating. Missing data shows as missing, and sample data is labelled as sample data.
- A badge marks the exception, never a state that nearly every row shares.
- Numbers go in front of items only when their order matters, as in steps or a ranking, or when people refer to them by number.
- Every text earns its place: nothing the screen already says elsewhere, and no line that tells the reader nothing. Help people need stays in view, said once.
- The words are the ones the screen's users know, with no internal or technical terms from the code.
- An error says what went wrong and what to do next, never only "Something went wrong". When the cause is unknown, it says what did not happen and what to try. A failed sign-in never reveals whether the account exists.
- No stock phrases that would fit any product, such as "seamless", "elevate your workflow" or "unlock the power of".
- Dates, times, numbers and amounts of money each keep one format for the same use across the screens, the one their users expect.
- A heading stands on its own, with no small label above it that repeats it or only decorates it.
- A button or link names what it does: "Save invoice", not "Submit" or "OK".
- A page, dialog or panel has one main action at most, and only its button stands out.
- Text takes its size from the project's own scale. Where it has none yet, define a short one once, with each step clearly larger than the one below it.
- A message that pops up and goes away (a toast) says only what the screen does not already show, or offers an undo.
- One dialog at a time: none opens on top of another, except a short confirmation of something that cannot be undone.
- A row that opens something opens from anywhere on it, through a real link or button, and each control inside the row keeps its own action. The row shows it under the pointer and on keyboard focus.
- Nothing jumps while the page loads: the space is kept from the start, and every loading placeholder shares one style and the size of what replaces it.
- Motion shows that something changed or where it went. Content does not fade or slide in only because the page loaded or was scrolled, and motion follows the system's reduced-motion setting.
- A scrollbar the page shows fits the design, and the area still scrolls by mouse, touch and keyboard.
- A border separates only what spacing or tone does not separate already. A field keeps the outline that shows where to type.
- A rounded box close inside another takes a smaller corner, the outer radius minus the gap between them, so the two curves run parallel. Where the gap is as large as the outer radius or larger, the inner box keeps its usual corner.
- Pages of the same kind share one content width.
- Things meant to line up do so exactly: text, icons, fields and columns sit on shared edges, not a few pixels apart. Numbers people compare down a column line up digit under digit: right-aligned with the same number of decimals, in digits of equal width.
- Labels use plain characters: no arrows, stars or other symbols as ornament. An arrow icon on a button or link stands for what it does, such as back, next, download or open a menu, and is never added for looks.
