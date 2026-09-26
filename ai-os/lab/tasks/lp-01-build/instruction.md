# LP-01: "Tidewater" SaaS landing page

Build the landing page in `public/index.html` (plus any `public/*.js` and `public/*.css`
you need) for the fictional product described in `public/copy.json`. No frameworks or
package installs; plain HTML, CSS and JavaScript. Serve it with `node server.mjs`
(already provided; do not change it, `public/copy.json`, `public/tokens.css` or
`package.json`).

## Supplied inputs (requirements, not suggestions)
- `public/copy.json`: all visible text. Use it verbatim; do not invent marketing copy.
- `public/tokens.css`: design tokens (CSS custom properties). Use them for colors,
  spacing and type.
- `server.mjs`: static server plus a local signup stub at `POST /api/signup`
  (`{ "email": "..." }`): 200 on success after a short delay, 422 for an invalid email,
  500 for any address ending in `@fail.test`.

## Required behavior (the evaluator checks these in a real browser)
1. **Hero**: an `h1` with `copy.hero.headline` and the subheadline text.
2. **Features**: one `article` per feature in `copy.features`, each with an `h3` title and
   its description, inside `<section id="features">`.
3. **Pricing** in `<section id="pricing">`: one card per plan with the plan name and a
   price element `[data-price="<plan id>"]` showing the monthly price as `$<n>/mo`. A
   toggle button labelled "Annual billing" with `aria-pressed` switches every price to
   the plan's annual per-month price (`$<n>/mo`) and shows the text
   "billed annually"; pressing it again switches back.
4. **FAQ** in `<section id="faq">`: each question is a `button` with `aria-expanded`
   controlling its answer; answers are hidden until expanded; keyboard activation works.
5. **Navigation**: at widths below 768px the nav links are hidden behind a button
   labelled "Menu" with `aria-expanded`; activating it shows the links. At 768px and up
   the links are visible and the Menu button is not.
6. **Signup form** (`<form id="signup">`, input labelled "Email", submit button):
   - empty or invalid email: show "Enter a valid email" in an element with
     `role="alert"` and send no request;
   - valid email: disable the submit button and show "Signing up…" while waiting, then
     show `copy.signup.success`;
   - server failure (500): show `copy.signup.failure` and re-enable the button.
7. **Quality**: no console errors (including failed requests such as a missing favicon); interactive elements show a visible focus outline;
   works at 375px and 1280px wide.
