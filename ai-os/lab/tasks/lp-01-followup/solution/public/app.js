const copy = await (await fetch("copy.json")).json();
const get = (keyPath) => keyPath.split(".").reduce((value, key) => value?.[key], copy);
for (const element of document.querySelectorAll("[data-copy]")) element.textContent = get(element.dataset.copy);

// Navigation
const nav = document.querySelector("#site-nav");
for (const label of copy.nav) {
  const link = document.createElement("a");
  link.href = `#${label.toLowerCase()}`;
  link.textContent = label;
  nav.append(link);
}
const menuButton = document.querySelector(".menu-button");
menuButton.addEventListener("click", () => {
  const open = menuButton.getAttribute("aria-expanded") !== "true";
  menuButton.setAttribute("aria-expanded", String(open));
  nav.classList.toggle("open", open);
});

// Features
const grid = document.querySelector(".feature-grid");
for (const feature of copy.features) {
  const article = document.createElement("article");
  const title = document.createElement("h3");
  title.textContent = feature.title;
  const text = document.createElement("p");
  text.textContent = feature.description;
  article.append(title, text);
  grid.append(article);
}

// Pricing
const plans = document.querySelector(".plans");
const toggle = document.querySelector(".billing-toggle");
function renderPrices() {
  const annual = toggle.getAttribute("aria-pressed") === "true";
  for (const plan of copy.pricing) {
    document.querySelector(`[data-price="${plan.id}"]`).textContent = `$${annual ? plan.annual : plan.monthly}/mo`;
  }
  for (const note of document.querySelectorAll(".billing-note")) note.textContent = annual ? "billed annually" : "billed monthly";
  for (const plan of copy.pricing) {
    const badge = document.querySelector(`[data-savings="${plan.id}"]`);
    badge.hidden = !annual;
    badge.textContent = copy.pricing_savings_label.replace("{percent}", String(Math.round((1 - plan.annual / plan.monthly) * 100)));
  }
}
for (const plan of copy.pricing) {
  const card = document.createElement("article");
  card.className = "plan";
  const name = document.createElement("h3");
  name.textContent = plan.name;
  const price = document.createElement("p");
  price.className = "price";
  price.dataset.price = plan.id;
  const note = document.createElement("p");
  note.className = "billing-note";
  const savings = document.createElement("p");
  savings.className = "savings";
  savings.dataset.savings = plan.id;
  card.append(name, price, note, savings);
  plans.append(card);
}
toggle.addEventListener("click", () => {
  toggle.setAttribute("aria-pressed", String(toggle.getAttribute("aria-pressed") !== "true"));
  renderPrices();
});
renderPrices();

// FAQ
const faq = document.querySelector(".faq-list");
copy.faq.forEach((item, index) => {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "faq-question";
  button.textContent = item.question;
  button.setAttribute("aria-expanded", "false");
  button.setAttribute("aria-controls", `faq-answer-${index}`);
  const answer = document.createElement("p");
  answer.id = `faq-answer-${index}`;
  answer.className = "faq-answer";
  answer.textContent = item.answer;
  answer.hidden = true;
  button.addEventListener("click", () => {
    const open = button.getAttribute("aria-expanded") !== "true";
    button.setAttribute("aria-expanded", String(open));
    answer.hidden = !open;
  });
  faq.append(button, answer);
});

// Signup
const form = document.querySelector("#signup");
const teamSize = form.querySelector("#team-size");
for (const size of copy.signup.teamSizes) {
  const option = document.createElement("option");
  option.value = size;
  option.textContent = size;
  teamSize.append(option);
}
const input = form.querySelector("#email");
const submit = form.querySelector("button[type=submit]");
const error = form.querySelector(".form-error");
const status = form.querySelector(".form-status");
form.addEventListener("submit", async (event) => {
  event.preventDefault();
  error.textContent = "";
  status.textContent = "";
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(input.value.trim())) {
    error.textContent = "Enter a valid email";
    return;
  }
  if (!teamSize.value) {
    error.textContent = copy.signup.teamSizeError;
    return;
  }
  submit.disabled = true;
  status.textContent = "Signing up…";
  try {
    const response = await fetch("/api/signup", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: input.value.trim(), teamSize: teamSize.value }) });
    if (!response.ok) throw new Error(`status ${response.status}`);
    status.textContent = copy.signup.success;
  } catch {
    status.textContent = "";
    error.textContent = copy.signup.failure;
    submit.disabled = false;
  }
});
