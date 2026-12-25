// HTML from a file is untrusted: a README, a notebook's stored output. One
// sanitizer for every place that shows it.

import DOMPurify from "dompurify";

const ALLOWED_URI = /^(?:https?:|mailto:|#|blob:|data:image\/(?:png|jpe?g|gif|webp);)/i;

/**
 * Markup that is safe to put in the page: no scripts, handlers, styles,
 * forms or frames; no class or id, so it cannot dress up as part of the
 * IDE; no remote images (tracking pixels); links open elsewhere.
 */
export function safeHtml(raw: string): string {
  const clean = DOMPurify.sanitize(raw, {
    ALLOWED_URI_REGEXP: ALLOWED_URI,
    FORBID_TAGS: ["style", "form", "input", "button", "textarea", "select", "iframe"],
    FORBID_ATTR: ["style", "class", "id"],
  });
  const doc = new DOMParser().parseFromString(clean, "text/html");
  doc.querySelectorAll("img").forEach((img) => {
    if (!/^(blob:|data:)/i.test(img.getAttribute("src") ?? "")) img.replaceWith(doc.createTextNode(`[image: ${img.getAttribute("alt") ?? ""}]`));
  });
  doc.querySelectorAll("a").forEach((a) => {
    a.setAttribute("target", "_blank");
    a.setAttribute("rel", "noopener noreferrer nofollow");
  });
  return doc.body.innerHTML;
}
