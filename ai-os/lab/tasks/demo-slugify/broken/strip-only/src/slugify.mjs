export function slugify(text) {
  return String(text).toLowerCase().trim().replace(/ /g, "-");
}
