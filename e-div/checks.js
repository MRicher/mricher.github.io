"use strict";

// ------------------------------------------------------------
// Content checks, grouped by importance.
//
//   CRITICAL
//     1. Missing image alt text
//     2. Missing image caption
//     3. French image alt text / caption identical to the English one
//     4. Improper order of headers (e.g. <h1> followed by <h3>)
//     5. Bullet characters instead of a proper <ul><li> list
//     6. French link identical to the English one without an "anglais" disclaimer
//
//   MODERATE
//     1. Extra line breaks
//     2. <br><br> used for paragraph spacing instead of <p>
//     3. Different number of paragraphs in English and French
//     4. Underlined text (should be bold)
//
// All checks work on the DOM nodes produced by cheerio (domhandler):
// el.name, el.attribs, el.children, el.parent, el.prev and text nodes (el.data).
// ------------------------------------------------------------


// ------------------------------------------------------------
// Small DOM helpers
// ------------------------------------------------------------

const BLOCK_TAGS = new Set([
  "p", "div", "ul", "ol", "li", "table", "tr", "td", "th", "section", "article",
  "header", "footer", "aside", "nav", "blockquote", "figure", "figcaption",
  "h1", "h2", "h3", "h4", "h5", "h6", "dl", "dt", "dd", "hr", "pre", "form"
]);

const INLINE_WRAPPERS = new Set([
  "strong", "b", "em", "i", "u", "span", "small", "mark", "abbr", "cite", "q", "sup", "sub"
]);

const isElement = node => !!node && node.type === "tag";

function walk(node, visit) {
  for (const child of node.children || []) {
    if (isElement(child)) {
      visit(child);
      walk(child, visit);
    }
  }
}

function textOf(node) {
  let text = "";

  (function collect(n) {
    for (const child of n.children || []) {
      if (child.type === "text") {
        text += child.data;
      } else if (isElement(child)) {
        collect(child);
      }
    }
  })(node);

  return text.replace(/\s+/g, " ").trim();
}

function attr(el, name) {
  const value = el.attribs && el.attribs[name];
  return value === undefined ? null : value;
}

function lineOf(el) {
  return el && el.sourceCodeLocation ? el.sourceCodeLocation.startLine : null;
}

function normalizeText(text) {
  return String(text || "").replace(/\s+/g, " ").trim().toLowerCase();
}

function truncate(text, max = 60) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  return clean.length > max ? clean.slice(0, max - 1) + "…" : clean;
}

function findAncestor(el, predicate) {
  for (let parent = el.parent; parent; parent = parent.parent) {
    if (isElement(parent) && predicate(parent)) return parent;
  }
  return null;
}

function baseName(src) {
  const clean = String(src || "").split(/[?#]/)[0];
  return clean.slice(clean.lastIndexOf("/") + 1).toLowerCase();
}

function lineAt(html, index) {
  return html.slice(0, index).split("\n").length;
}

function issue(severity, check, language, line, message) {
  return { severity, check, language, line: line || null, message };
}


// ------------------------------------------------------------
// Images
// ------------------------------------------------------------

function countImages(node) {
  let count = 0;
  walk(node, el => { if (el.name === "img") count++; });
  return count;
}

/**
 * Caption = non-empty <figcaption> of the surrounding <figure>, or
 * a nearby element whose class contains "caption".
 * Returns the caption text, or null when there is none.
 */
function findCaption(img) {
  const figure = findAncestor(img, el => el.name === "figure");

  if (figure) {
    let caption = null;

    walk(figure, el => {
      if (caption === null && el.name === "figcaption") {
        const text = textOf(el);
        if (text) caption = text;
      }
    });

    if (caption !== null) return caption;
  }

  // Look for class="...caption..." in the image's wrapper(s), as long as
  // the wrapper only holds this one image.
  let node = img.parent;

  for (let depth = 0; depth < 3 && isElement(node); depth++, node = node.parent) {
    if (["article", "main", "body", "section"].includes(node.name)) break;
    if (countImages(node) > 1) break;

    let found = null;

    walk(node, el => {
      if (found === null && el !== img && /caption/i.test(attr(el, "class") || "")) {
        const text = textOf(el);
        if (text) found = text;
      }
    });

    if (found !== null) return found;
  }

  return null;
}

/**
 * The <figcaption> of the image's nearest <figure>.
 * Returns { found, text }: found = a <figcaption> exists, text = its text ("" if empty).
 */
function figcaptionOf(img) {
  const figure = findAncestor(img, el => el.name === "figure");
  const result = { found: false, text: "" };
  if (!figure) return result;

  walk(figure, el => {
    if (el.name !== "figcaption" || result.text) return;
    result.found = true;
    result.text = textOf(el);
  });

  return result;
}

/**
 * True when the image sits in a caption container that exists but is empty:
 * a <figcaption> in its <figure>, or an element with a "caption" class
 * in its single-image wrapper. Used to tell "empty caption" from "no caption".
 */
function hasEmptyCaptionElement(img) {
  const isCaptionEl = el =>
    el !== img && (el.name === "figcaption" || /caption/i.test(attr(el, "class") || ""));

  const figure = findAncestor(img, el => el.name === "figure");
  let found = false;

  if (figure) {
    walk(figure, el => { if (isCaptionEl(el)) found = true; });
    if (found) return true;
  }

  let node = img.parent;

  for (let depth = 0; depth < 3 && isElement(node); depth++, node = node.parent) {
    if (["article", "main", "body", "section"].includes(node.name)) break;
    if (countImages(node) > 1) break;

    walk(node, el => { if (isCaptionEl(el)) found = true; });
    if (found) return true;
  }

  return false;
}

/**
 * Image type, from the markup around the <img>:
 *   "gallery"  inside a list item of an unordered list (<ul><li>…<img>)
 *   "primary"  inside a <figure>
 *   "other"    neither of the above
 * A gallery item wins over a <figure>, so <ul><li><figure><img> is a gallery image.
 */
function imageType(img) {
  const listItem = findAncestor(img, el =>
    el.name === "li" && isElement(el.parent) && el.parent.name === "ul"
  );
  if (listItem) return "gallery";

  if (findAncestor(img, el => el.name === "figure")) return "primary";

  return "other";
}

function collectImages(root) {
  const images = [];

  walk(root, el => {
    if (el.name !== "img") return;

    const alt = attr(el, "alt");
    const type = imageType(el);
    let caption;
    let captionEmpty;

    if (type === "primary") {
      // Primary images: the caption is the <figcaption> of the <figure>, nothing else.
      const fig = figcaptionOf(el);
      caption = fig.text || null;
      captionEmpty = fig.found && !fig.text;
    } else {
      caption = findCaption(el);
      captionEmpty = caption === null && hasEmptyCaptionElement(el);
    }

    images.push({
      el,
      type,
      src: attr(el, "src") || "",
      alt: alt === null ? null : alt.trim(),
      caption,
      captionEmpty
    });
  });

  return images;
}

const IMAGE_TYPE_LABEL = {
  primary: "Primary image",
  gallery: "Gallery image",
  other: "Image"
};

function imageLabel(image) {
  return image.src ? `"${truncate(baseName(image.src) || image.src, 50)}"` : "(no src)";
}

function altIssue(image, language) {
  const line = lineOf(image.el);
  const name = `${IMAGE_TYPE_LABEL[image.type]} ${imageLabel(image)}`;

  if (image.alt === null) {
    return issue("critical", "image-alt", language, line, `${name} is missing alt text.`);
  }
  if (image.alt === "") {
    return issue("critical", "image-alt", language, line, `${name} has empty alt text.`);
  }
  return null;
}

function captionIssue(image, language) {
  if (image.caption !== null) return null;

  const line = lineOf(image.el);
  const name = `${IMAGE_TYPE_LABEL[image.type]} ${imageLabel(image)}`;

  return issue("critical", "image-caption", language, line,
    image.captionEmpty ? `${name} has an empty caption.` : `${name} has no caption.`);
}

// 1 + 2. Missing alt text / caption, depending on the image type:
//   primary (<figure>)   -> caption only
//   gallery (<ul><li>)   -> alt text only
//   other                -> both (previous behaviour)
// Each image on the page is checked by its own type, so a page with both a
// primary image and a gallery gets the right check for each one.
function checkImageAltAndCaption(images, language) {
  const issues = [];

  for (const image of images) {
    const checkAlt = image.type === "gallery" || image.type === "other";
    const checkCaption = image.type === "primary" || image.type === "other";

    const found = [
      checkAlt ? altIssue(image, language) : null,
      checkCaption ? captionIssue(image, language) : null
    ];

    for (const item of found) {
      if (item) issues.push(item);
    }
  }

  return issues;
}

// 3. French alt text / caption must differ from the English ones.
//    Images are paired by file name first, then by position.
function checkFrenchImageTextDiffers(enImages, frImages) {
  const issues = [];
  const used = new Set();

  frImages.forEach((fr, index) => {
    let match = enImages.findIndex((en, i) =>
      !used.has(i) && baseName(en.src) && baseName(en.src) === baseName(fr.src)
    );

    if (match < 0 && index < enImages.length && !used.has(index)) {
      match = index;
    }

    if (match < 0) return;

    used.add(match);
    const en = enImages[match];
    const line = lineOf(fr.el);

    // Same rule as the missing-text check: primary images -> caption only,
    // gallery images -> alt text only, anything else -> both.
    const compareAlt = fr.type !== "primary";
    const compareCaption = fr.type !== "gallery";

    if (compareAlt && fr.alt && en.alt && normalizeText(fr.alt) === normalizeText(en.alt)) {
      issues.push(issue("critical", "image-alt-same", "FR", line,
        `French alt text of ${imageLabel(fr)} is identical to the English one: "${truncate(fr.alt)}"`));
    }

    if (compareCaption && fr.caption && en.caption && normalizeText(fr.caption) === normalizeText(en.caption)) {
      issues.push(issue("critical", "image-caption-same", "FR", line,
        `French caption of ${imageLabel(fr)} is identical to the English one: "${truncate(fr.caption)}"`));
    }
  });

  return issues;
}


// ------------------------------------------------------------
// 4. Header order: a header may not skip a level going down
//    (<h1> -> <h3>). Going back up (<h3> -> <h2>) is fine.
// ------------------------------------------------------------

function checkHeaderOrder(root, language) {
  const issues = [];
  let previous = 0;

  walk(root, el => {
    const match = /^h([1-6])$/.exec(el.name);
    if (!match) return;

    const level = Number(match[1]);

    if (previous && level > previous + 1) {
      issues.push(issue("critical", "header-order", language, lineOf(el),
        `Header level skipped: <h${previous}> is followed by <h${level}> "${truncate(textOf(el))}".`));
    }

    previous = level;
  });

  return issues;
}


// ------------------------------------------------------------
// 5. Bullet characters instead of <ul><li>
// ------------------------------------------------------------

const BULLET_START = /^\s*(?:[•●▪◦‣∙·►➢■□▫]|[-*]\s)/u;

function atLineStart(textNode) {
  let previous = textNode.prev;

  while (previous && previous.type === "text" && !previous.data.trim()) {
    previous = previous.prev;
  }

  if (!previous) return true;

  return isElement(previous) && (previous.name === "br" || BLOCK_TAGS.has(previous.name));
}

function checkBulletCharacters(root, language) {
  const byParent = new Map();

  walk(root, el => {
    if (el.name === "pre" || el.name === "code") return;

    for (const child of el.children || []) {
      if (child.type !== "text" || !BULLET_START.test(child.data)) continue;
      if (!atLineStart(child)) continue;

      const entry = byParent.get(el) || { count: 0, sample: child.data };
      entry.count++;
      byParent.set(el, entry);
    }
  });

  const issues = [];

  for (const [el, entry] of byParent) {
    issues.push(issue("critical", "bullet-characters", language, lineOf(el),
      `${entry.count} line(s) in <${el.name}> start with a bullet character ` +
      `("${truncate(entry.sample, 40)}"). Use <ul><li> instead.`));
  }

  return issues;
}


// ------------------------------------------------------------
// 6. French link identical to the English link: an "anglais"
//    disclaimer must follow it.
// ------------------------------------------------------------

function normalizeUrl(href, base) {
  try {
    const url = new URL(href, base);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    url.hash = "";
    return url.href.replace(/\/$/, "");
  } catch {
    return null;
  }
}

function collectLinks(root, baseUrl) {
  const links = [];

  walk(root, el => {
    if (el.name !== "a") return;

    const href = attr(el, "href");
    if (!href) return;

    const url = normalizeUrl(href, baseUrl);
    if (url) links.push({ el, url, text: textOf(el) });
  });

  return links;
}

function containsLink(el) {
  if (el.name === "a") return true;

  let found = false;
  walk(el, child => { if (child.name === "a") found = true; });
  return found;
}

// Text right after the link: inside the same parent, climbing out of inline
// wrappers such as <strong><a>…</a></strong>. It stops at the next link (text after
// that belongs to the next link) and at <br>, and only the first characters count.
function followingText(node) {
  let current = node;

  for (let level = 0; level < 3 && current; level++) {
    let text = "";

    for (let sibling = current.next; sibling; sibling = sibling.next) {
      if (sibling.type === "text") {
        text += sibling.data;
      } else if (isElement(sibling)) {
        if (sibling.name === "br" || containsLink(sibling)) break;
        text += " " + textOf(sibling);
      }
    }

    text = text.replace(/\s+/g, " ").trim();
    if (text) return text.slice(0, 60);

    const parent = current.parent;
    if (isElement(parent) && INLINE_WRAPPERS.has(parent.name)) {
      current = parent;
    } else {
      break;
    }
  }

  return "";
}

function checkFrenchLinkDisclaimers(enRoot, frRoot, enUrl, frUrl) {
  const issues = [];
  const englishLinks = new Set(collectLinks(enRoot, enUrl).map(link => link.url));

  for (const link of collectLinks(frRoot, frUrl)) {
    if (!englishLinks.has(link.url)) continue;
    if (/anglais/i.test(followingText(link.el))) continue;

    issues.push(issue("critical", "link-disclaimer", "FR", lineOf(link.el),
      `Link is the same as on the English page but no "anglais" disclaimer follows it: ` +
      `"${truncate(link.text, 40) || link.url}"`));
  }

  return issues;
}


// ------------------------------------------------------------
// MODERATE
// ------------------------------------------------------------

// 1 + 2. Line breaks in the raw HTML.
//   3+ consecutive <br>, empty <p>, <br> at the end of a <p>   -> extra line breaks
//   exactly 2 consecutive <br>                                  -> use <p> instead
function checkLineBreaks(html, language) {
  const issues = [];
  let match;

  const brRuns = /(?:<br\b[^>]*>\s*){2,}/gi;

  while ((match = brRuns.exec(html)) !== null) {
    const count = (match[0].match(/<br\b/gi) || []).length;
    const line = lineAt(html, match.index);

    if (count >= 3) {
      issues.push(issue("moderate", "extra-breaks", language, line,
        `${count} consecutive <br> elements create excessive line spacing.`));
    } else {
      issues.push(issue("moderate", "br-paragraph", language, line,
        "Two <br> elements are used as paragraph spacing. Use separate <p> elements instead."));
    }
  }

  const emptyParagraph = /<p\b[^>]*>(?:\s|&nbsp;|\u00a0)*<\/p>/gi;

  while ((match = emptyParagraph.exec(html)) !== null) {
    issues.push(issue("moderate", "extra-breaks", language, lineAt(html, match.index),
      "Empty <p></p> element creates extra line spacing."));
  }

  const trailingBreak = /<br\b[^>]*>\s*<\/p>/gi;

  while ((match = trailingBreak.exec(html)) !== null) {
    issues.push(issue("moderate", "extra-breaks", language, lineAt(html, match.index),
      "<br> at the end of a paragraph creates extra line spacing."));
  }

  return issues;
}

// 3. Same number of (non-empty) paragraphs in both languages
function countParagraphs(root) {
  let count = 0;

  walk(root, el => {
    if (el.name !== "p") return;

    const skip = findAncestor(el, p =>
      ["figcaption", "aside", "nav", "footer", "form"].includes(p.name)
    );

    if (!skip && textOf(el)) count++;
  });

  return count;
}

function checkParagraphCounts(enRoot, frRoot) {
  const en = countParagraphs(enRoot);
  const fr = countParagraphs(frRoot);

  if (en === fr) return [];

  return [issue("moderate", "paragraph-count", "EN/FR", null,
    `Different number of paragraphs: English has ${en}, French has ${fr}.`)];
}

// 4. Underlined text (bold should be used instead)
function checkUnderline(root, language) {
  const issues = [];

  walk(root, el => {
    if (el.name === "a") return;

    const style = attr(el, "style") || "";
    const css = attr(el, "class") || "";

    const underlined =
      el.name === "u" ||
      /text-decoration[^;]*underline/i.test(style) ||
      /(^|\s)underline(\s|$)/i.test(css);

    if (underlined) {
      issues.push(issue("moderate", "underline", language, lineOf(el),
        `Underlined text "${truncate(textOf(el), 40)}". Use bold (<strong>) instead.`));
    }
  });

  return issues;
}


// ------------------------------------------------------------
// Groups
// ------------------------------------------------------------

/**
 * @param {object} page  { enHtml, frHtml, enUrl, frUrl,
 *                         enArticle, frArticle, enMain, frMain }  (DOM elements)
 */
function runCriticalChecks(page) {
  const enImages = collectImages(page.enArticle);
  const frImages = collectImages(page.frArticle);

  return [
    ...checkImageAltAndCaption(enImages, "EN"),
    ...checkImageAltAndCaption(frImages, "FR"),
    ...checkFrenchImageTextDiffers(enImages, frImages),
    ...checkHeaderOrder(page.enMain, "EN"),
    ...checkHeaderOrder(page.frMain, "FR"),
    ...checkBulletCharacters(page.enArticle, "EN"),
    ...checkBulletCharacters(page.frArticle, "FR"),
    ...checkFrenchLinkDisclaimers(page.enArticle, page.frArticle, page.enUrl, page.frUrl)
  ];
}

function runModerateChecks(page) {
  return [
    ...checkLineBreaks(page.enHtml, "EN"),
    ...checkLineBreaks(page.frHtml, "FR"),
    ...checkParagraphCounts(page.enArticle, page.frArticle),
    ...checkUnderline(page.enArticle, "EN"),
    ...checkUnderline(page.frArticle, "FR")
  ];
}

module.exports = {
  runCriticalChecks,
  runModerateChecks
};
