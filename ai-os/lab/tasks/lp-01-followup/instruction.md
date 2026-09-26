# LP-01 follow-up: pricing savings and team size

The Tidewater page in `public/` implements stage 1 (see the brief summary below). Change
pricing and signup behavior without breaking anything that already works. New copy has
been added to `public/copy.json` (still supplied, still protected).

1. **Savings badge**: when annual billing is on, each plan card shows
   `[data-savings="<plan id>"]` with `copy.pricing_savings_label` where `{percent}` is
   `round((1 - annual / monthly) * 100)` (for example "Save 17%"). When annual billing is
   off, the badge is hidden or absent.
2. **Team size**: the signup form gets a required `select` labelled
   `copy.signup.teamSizeLabel` with an empty default option and one option per
   `copy.signup.teamSizes`. Submitting without a team size shows
   `copy.signup.teamSizeError` in the `role="alert"` element and sends no request.
   The signup request body becomes `{ "email": "...", "teamSize": "<selected>" }`.
3. Everything from stage 1 must still hold: supplied copy verbatim, features, pricing
   toggle, FAQ keyboard behavior, mobile Menu, email validation, loading, success and
   failure states, no console errors, visible focus.
