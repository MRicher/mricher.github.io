
const { XMLParser } = require("fast-xml-parser");
const cheerio = require("cheerio");
const { runCriticalChecks, runModerateChecks } = require("./checks");

const DEFAULT_RSS_URL = "https://rcmp.ca/en/news-nouvelles/rss/bc-cb";
const DEFAULT_MAX_AGE_DAYS = 14;

// ------------------------------------------------------------
// Fetch
// ------------------------------------------------------------

async function fetchText(url) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(30000),
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
        "(KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36"
    }
  });

  if (!response.ok) {
    throw new Error(`HTTP ${response.status} fetching ${url}`);
  }

  return await response.text();
}


// ------------------------------------------------------------
// RSS
// ------------------------------------------------------------

async function getRecentReleases(rssUrl = DEFAULT_RSS_URL, maxAgeDays = DEFAULT_MAX_AGE_DAYS) {
  const xml = await fetchText(rssUrl);

  const parser = new XMLParser({
    ignoreAttributes: false
  });

  const data = parser.parse(xml);

  let items = data?.rss?.channel?.item || [];

  if (!Array.isArray(items)) {
    items = [items];
  }

  const cutoff = new Date(
    Date.now() - maxAgeDays * 24 * 60 * 60 * 1000
  );

  return items
    .map(item => ({
      title: item.title || "(No title)",
      link: item.link,
      pubDate: item.pubDate ? new Date(item.pubDate) : null
    }))
    .filter(item =>
      item.link &&
      item.pubDate &&
      !Number.isNaN(item.pubDate.getTime()) &&
      item.pubDate >= cutoff
    )
    .sort((a, b) => b.pubDate - a.pubDate);
}


// ------------------------------------------------------------
// Find French article
// ------------------------------------------------------------

function findFrenchLink(html, englishUrl) {
  const $ = cheerio.load(html);

  let frenchUrl = null;

  $("a").each((_, element) => {
    if (frenchUrl) return;

    const $a = $(element);

    const text = $a.text().trim();
    const ariaLabel = $a.attr("aria-label") || "";
    const title = $a.attr("title") || "";
    const hreflang = ($a.attr("hreflang") || "").toLowerCase();

    const combined = `${text} ${ariaLabel} ${title}`.toLowerCase();

    const looksFrench =
      text === "Français" ||
      text === "Francais" ||
      combined.includes("français") ||
      combined.includes("francais") ||
      hreflang === "fr" ||
      hreflang.startsWith("fr-");

    if (!looksFrench) return;

    const href = $a.attr("href");

    if (!href) return;

    try {
      frenchUrl = new URL(href, englishUrl).href;
    } catch {
      // Ignore malformed URLs.
    }
  });

  return frenchUrl;
}


// ------------------------------------------------------------
// Article root
// ------------------------------------------------------------

function getArticleRoot(html) {
  // sourceCodeLocationInfo lets the content checks report line numbers.
  const $ = cheerio.load(html, { sourceCodeLocationInfo: true });

  let root = $("main article").first();

  if (!root.length) {
    root = $("article").first();
  }

  if (!root.length) {
    root = $("main").first();
  }

  if (!root.length) {
    root = $("body").first();
  }

  // Remove elements that aren't relevant to the article structure.
  root.find("script, style, noscript, template").remove();

  return root;
}


// <main> (or <body>): used for checks that need the page's <h1> too,
// which can sit outside the <article> element.
function getMainRoot(html) {
  const $ = cheerio.load(html, { sourceCodeLocationInfo: true });

  let root = $("main").first();

  if (!root.length) {
    root = $("body").first();
  }

  root.find("script, style, noscript, template").remove();

  return root;
}


// ------------------------------------------------------------
// Build structural tree
//
// We compare tags only.
// Text, whitespace, comments and attributes are ignored.
//
// Optional groups (chosen in the GUI):
//
//   checkHeaders   (default true)
//     false: <h1>-<h6> are ignored completely (tag and contents).
//
//   checkMinorTags (default false)
//     false: minor formatting tags are ignored.
//            <sup> and <sub> are dropped with their contents (as in the
//            original script); the others are unwrapped, so any nested
//            structural tags (e.g. <a>) are still compared.
// ------------------------------------------------------------

const HEADER_TAGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6"]);

// Ignored together with their contents.
const MINOR_DROP_TAGS = new Set(["sup", "sub"]);

// Ignored, but their children are kept.
const MINOR_UNWRAP_TAGS = new Set([
  "abbr", "em", "i", "strong", "b", "u", "s", "small",
  "mark", "cite", "q", "dfn", "del", "ins"
]);

function buildStructuralTree(html, { checkHeaders = true, checkMinorTags = false } = {}) {
  const root = getArticleRoot(html);

  // Returns a list of nodes: empty (ignored), one node, or the
  // children of an unwrapped tag.
  function buildNodes(element) {
    if (!element || element.type !== "tag") {
      return [];
    }

    const tag = element.name.toLowerCase();

    if (!checkHeaders && HEADER_TAGS.has(tag)) {
      return [];
    }

    if (!checkMinorTags && MINOR_DROP_TAGS.has(tag)) {
      return [];
    }

    const children = [];

    for (const child of element.children || []) {
      children.push(...buildNodes(child));
    }

    if (!checkMinorTags && MINOR_UNWRAP_TAGS.has(tag)) {
      return children;
    }

    return [{
      tag,
      children
    }];
  }

  const rootElement = root[0];

  if (!rootElement) {
    return {
      tag: "article",
      children: []
    };
  }

  return buildNodes(rootElement)[0];
}


// ------------------------------------------------------------
// Structural comparison helpers
// ------------------------------------------------------------

function nodeSignature(node) {
  if (!node) return null;
  return node.tag;
}


function isIgnorableNode(node) {
  // Ignored tags are already left out when the tree is built
  // (see buildStructuralTree), so only empty nodes are skipped here.
  return !node;
}


// ------------------------------------------------------------
// Smart sibling alignment
//
// Instead of blindly comparing:
//
//   EN child #1 <-> FR child #1
//   EN child #2 <-> FR child #2
//
// this finds a lower-cost alignment between the two sibling lists.
//
// This prevents an inserted/deleted inline element from shifting
// every subsequent node and generating false positives.
// ------------------------------------------------------------

function alignChildren(enChildren, frChildren) {
  const en = enChildren.filter(node => !isIgnorableNode(node));
  const fr = frChildren.filter(node => !isIgnorableNode(node));

  const m = en.length;
  const n = fr.length;

  const dp = Array.from({ length: m + 1 }, () =>
    Array(n + 1).fill(0)
  );

  const back = Array.from({ length: m + 1 }, () =>
    Array(n + 1).fill(null)
  );

  // Cost of treating a node as missing/extra.
  const GAP_COST = 2;

  // Cost of matching different tags.
  const MISMATCH_COST = 4;

  // Cost of matching identical tags.
  const MATCH_COST = 0;

  for (let i = 1; i <= m; i++) {
    dp[i][0] = i * GAP_COST;
    back[i][0] = "delete";
  }

  for (let j = 1; j <= n; j++) {
    dp[0][j] = j * GAP_COST;
    back[0][j] = "insert";
  }

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const sameTag =
        nodeSignature(en[i - 1]) === nodeSignature(fr[j - 1]);

      const matchCost =
        dp[i - 1][j - 1] +
        (sameTag ? MATCH_COST : MISMATCH_COST);

      const deleteCost =
        dp[i - 1][j] + GAP_COST;

      const insertCost =
        dp[i][j - 1] + GAP_COST;

      const best = Math.min(
        matchCost,
        deleteCost,
        insertCost
      );

      dp[i][j] = best;

      if (best === matchCost) {
        back[i][j] = "match";
      } else if (best === deleteCost) {
        back[i][j] = "delete";
      } else {
        back[i][j] = "insert";
      }
    }
  }

  const alignment = [];

  let i = m;
  let j = n;

  while (i > 0 || j > 0) {
    const operation = back[i][j];

    if (operation === "match") {
      alignment.unshift({
        type: "match",
        en: en[i - 1],
        fr: fr[j - 1]
      });

      i--;
      j--;
    } else if (operation === "delete") {
      alignment.unshift({
        type: "missing_in_french",
        en: en[i - 1],
        fr: null
      });

      i--;
    } else if (operation === "insert") {
      alignment.unshift({
        type: "extra_in_french",
        en: null,
        fr: fr[j - 1]
      });

      j--;
    } else {
      break;
    }
  }

  return alignment;
}


// ------------------------------------------------------------
// Compare structural trees
// ------------------------------------------------------------

function compareTrees(enNode, frNode, path = "article") {
  const differences = [];

  if (!enNode && !frNode) {
    return differences;
  }

  if (!enNode) {
    differences.push({
      type: "EXTRA_IN_FRENCH",
      frTag: frNode.tag,
      path
    });

    return differences;
  }

  if (!frNode) {
    differences.push({
      type: "MISSING_IN_FRENCH",
      enTag: enNode.tag,
      path
    });

    return differences;
  }

  // Different tags at the same structural position.
  if (enNode.tag !== frNode.tag) {
    differences.push({
      type: "TAG_MISMATCH",
      enTag: enNode.tag,
      frTag: frNode.tag,
      path
    });

    // Stop here to avoid cascading errors.
    return differences;
  }

  const alignment = alignChildren(
    enNode.children || [],
    frNode.children || []
  );

  const tagCounts = {};

  for (const item of alignment) {
    let tag;

    if (item.en) {
      tag = item.en.tag;
    } else if (item.fr) {
      tag = item.fr.tag;
    }

    if (!tag) continue;

    tagCounts[tag] =
      (tagCounts[tag] || 0) + 1;

    const childPath =
      `${path}/${tag}[${tagCounts[tag]}]`;

    if (item.type === "match") {
      differences.push(
        ...compareTrees(
          item.en,
          item.fr,
          childPath
        )
      );
    } else if (item.type === "missing_in_french") {
      differences.push({
        type: "MISSING_IN_FRENCH",
        enTag: item.en.tag,
        path: childPath
      });
    } else if (item.type === "extra_in_french") {
      differences.push({
        type: "EXTRA_IN_FRENCH",
        frTag: item.fr.tag,
        path: childPath
      });
    }
  }

  return differences;
}


// ------------------------------------------------------------
// Find approximate source line for a tag.
//
// NOTE:
// This is an approximate line number. If the same tag appears
// many times, this simple lookup may identify the first occurrence.
// The structural comparison itself does not depend on line numbers.
// ------------------------------------------------------------

function findTagLine(html, tagName, occurrence = 1) {
  const regex = new RegExp(
    `<${tagName}\\b`,
    "gi"
  );

  let count = 0;
  let match;

  while ((match = regex.exec(html)) !== null) {
    count++;

    if (count === occurrence) {
      return html
        .slice(0, match.index)
        .split("\n").length;
    }
  }

  return "?";
}


// ------------------------------------------------------------
// Formatting helpers
// ------------------------------------------------------------

function formatDate(date) {
  return date.toLocaleString("en-CA", {
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  });
}


// ------------------------------------------------------------
// Spacing quality check
//
// Rules:
//   1 <br>  -> OK
//   2 <br>  -> OK
//   3+ <br> -> WARNING
//
// Also warns on empty <p></p>.
// ------------------------------------------------------------

function checkExtraLineSpacing(html, language) {
  const warnings = [];

  // Only warn for 3 or more consecutive <br> elements.
  const brRegex = /(?:<br\b[^>]*>\s*){3,}/gi;

  let match;

  while ((match = brRegex.exec(html)) !== null) {
    const line =
      html.slice(0, match.index).split("\n").length;

    const brCount =
      (match[0].match(/<br\b/gi) || []).length;

    warnings.push({
      language,
      line,
      message:
        `${brCount} consecutive <br> elements may create ` +
        `excessive line spacing.`
    });
  }

  // Empty <p></p>, including whitespace-only paragraphs.
  const emptyPRegex =
    /<p\b[^>]*>\s*<\/p>/gi;

  while ((match = emptyPRegex.exec(html)) !== null) {
    const line =
      html.slice(0, match.index).split("\n").length;

    warnings.push({
      language,
      line,
      message:
        "Empty <p></p> element may create extra line spacing."
    });
  }

  return warnings;
}


// ------------------------------------------------------------
// Header quality check
//
// 1. Warn when h1-h6 ends with a period.
// 2. Heuristically warn when headers appear to use title case
//    instead of sentence case.
//
// This is intentionally a WARNING only.
// ------------------------------------------------------------

function checkHeaderQuality(html, language) {
  const warnings = [];

  const headerRegex =
    /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi;

  // Known organizational/proper-name phrases that commonly appear
  // in RCMP headings and legitimately use capitalization.
  const allowedTitleCasePhrases = [
    "Canadian Mounted Police",
    "Canadian Mounted Police Corporate",
    "Royal Canadian Mounted Police",
    "Royal Canadian Mounted Police Corporate",
    "Gendarmerie royale du Canada",
    "Gendarmerie royale du Canada Corporate"
  ];

  let match;

  while ((match = headerRegex.exec(html)) !== null) {
    const level = match[1];
    const rawContent = match[2];

    // Remove inline HTML and normalize whitespace.
    const text = rawContent
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();

    if (!text) continue;

    const line =
      html.slice(0, match.index).split("\n").length;

    // ----------------------------------------------------------
    // 1. Warn if the header ends with a real sentence period.
    //
    // Don't warn for abbreviations such as:
    //   C.-B.
    //   B.C.
    //   etc.
    // ----------------------------------------------------------

    const endsWithAbbreviation =
      /(?:[A-Za-zÀ-ÖØ-öø-ÿ]\.-[A-Za-zÀ-ÖØ-öø-ÿ]\.|[A-Za-z]\.)$/.test(text) ||
      /(?:[A-Z]\.){2,}$/.test(text);

    if (/\.$/.test(text) && !endsWithAbbreviation) {
      warnings.push({
        language,
        line,
        message:
          `<h${level}> ends with a period: "${text}"`
      });
    }

    // ----------------------------------------------------------
    // 2. Sentence-case heuristic
    // ----------------------------------------------------------

    // If this is a known organizational phrase, don't flag it.
    const normalizedText = text
      .toLocaleLowerCase("en-CA");

    const isAllowedPhrase =
      allowedTitleCasePhrases.some(phrase =>
        normalizedText.includes(
          phrase.toLocaleLowerCase("en-CA")
        )
      );

    if (isAllowedPhrase) {
      continue;
    }

    const words =
      text.match(
        /\b[A-Za-zÀ-ÖØ-öø-ÿ][A-Za-zÀ-ÖØ-öø-ÿ'-]*\b/g
      );

    if (!words || words.length < 2) {
      continue;
    }

    // Ignore words that are entirely uppercase:
    // RCMP, BC, DNA, C, etc.
    const normalWords = words.filter(word => {
      return !/^[A-ZÀ-ÖØ-Þ]{1,}$/.test(word);
    });

    if (normalWords.length < 2) {
      continue;
    }

    // Find capitalized words after the first word.
    const suspiciousWords =
      normalWords.slice(1).filter(word => {
        return /^[A-ZÀ-ÖØ-Þ]/.test(word);
      });

    // A single capitalized word is very commonly a proper noun:
    //
    //   Chilliwack
    //   Canada
    //   Vancouver
    //   C
    //
    // Don't flag those.
    if (suspiciousWords.length < 2) {
      continue;
    }

    // If all the suspicious words form a likely proper-name group,
    // don't flag them.
    //
    // This catches things such as:
    //   Canadian Mounted Police
    //   Gendarmerie Canada
    //
    // We intentionally keep this conservative.
    const properNameIndicators = [
      "Canadian",
      "Mounted",
      "Police",
      "Canada",
      "Gendarmerie",
      "Royal",
      "Royal",
      "Vancouver",
      "British",
      "Columbia",
      "Québec",
      "Quebec",
      "Ontario",
      "Alberta",
      "Manitoba",
      "Saskatchewan",
      "Yukon"
    ];

    const allLookLikeProperName =
      suspiciousWords.every(word =>
        properNameIndicators.includes(word)
      );

    if (allLookLikeProperName) {
      continue;
    }

    warnings.push({
      language,
      line,
      message:
        `<h${level}> may not use sentence case. ` +
        `Possible title-case word(s): ` +
        `${suspiciousWords.join(", ")}`
    });
  }

  return warnings;
}

// ------------------------------------------------------------
// Structured results for the GUI
// (replaces the console output of the original script)
// ------------------------------------------------------------

function describeDifferences(differences, englishHtml, frenchHtml) {
  const tagOccurrenceEN = {};
  const tagOccurrenceFR = {};

  return differences.map(diff => {
    const out = {
      type: diff.type,
      path: diff.path,
      enTag: diff.enTag || null,
      frTag: diff.frTag || null,
      enLine: null,
      frLine: null
    };

    if (diff.type === "TAG_MISMATCH") {
      tagOccurrenceEN[diff.enTag] = (tagOccurrenceEN[diff.enTag] || 0) + 1;
      tagOccurrenceFR[diff.frTag] = (tagOccurrenceFR[diff.frTag] || 0) + 1;

      out.enLine = findTagLine(englishHtml, diff.enTag, tagOccurrenceEN[diff.enTag]);
      out.frLine = findTagLine(frenchHtml, diff.frTag, tagOccurrenceFR[diff.frTag]);
    } else if (diff.type === "MISSING_IN_FRENCH") {
      tagOccurrenceEN[diff.enTag] = (tagOccurrenceEN[diff.enTag] || 0) + 1;

      out.enLine = findTagLine(englishHtml, diff.enTag, tagOccurrenceEN[diff.enTag]);
    } else if (diff.type === "EXTRA_IN_FRENCH") {
      tagOccurrenceFR[diff.frTag] = (tagOccurrenceFR[diff.frTag] || 0) + 1;

      out.frLine = findTagLine(frenchHtml, diff.frTag, tagOccurrenceFR[diff.frTag]);
    }

    return out;
  });
}


const SEVERITY_ORDER = { critical: 0, moderate: 1, minor: 2 };
const LANGUAGE_ORDER = { EN: 0, FR: 1, "EN/FR": 2 };

/**
 * Checks one release. Never throws: problems are returned as a result.
 *
 * options (the three switches of the GUI):
 *   critical  (default true)   image alt/caption, header order, bullets, "anglais" disclaimers
 *   moderate  (default true)   line breaks, <p> vs <br>, paragraph count, underline
 *   minor     (default false)  minor formatting tags (<abbr> <em> <sup>...), header punctuation/case
 *
 * The HTML structure comparison (tag by tag) always runs.
 *
 * status: "checked" | "missing_french" | "error"
 */
async function analyzeRelease(
  release,
  assertAllowedUrl = url => url,
  { critical = true, moderate = true, minor = false } = {}
) {
  const result = {
    status: "checked",
    enUrl: release.link,
    frUrl: null,
    differences: [],
    warnings: [],
    error: null
  };

  try {
    assertAllowedUrl(release.link);
    const englishHtml = await fetchText(release.link);

    const frenchUrl = findFrenchLink(englishHtml, release.link);

    if (!frenchUrl) {
      result.status = "missing_french";
      return result;
    }

    assertAllowedUrl(frenchUrl);
    result.frUrl = frenchUrl;

    const frenchHtml = await fetchText(frenchUrl);

    // ---- HTML structure (always) ----
    const treeOptions = { checkHeaders: true, checkMinorTags: minor };

    const differences = compareTrees(
      buildStructuralTree(englishHtml, treeOptions),
      buildStructuralTree(frenchHtml, treeOptions)
    );

    result.differences = describeDifferences(differences, englishHtml, frenchHtml);

    // ---- Content checks, by group ----
    const warnings = [];

    if (critical || moderate) {
      const page = {
        enHtml: englishHtml,
        frHtml: frenchHtml,
        enUrl: release.link,
        frUrl: frenchUrl,
        enArticle: getArticleRoot(englishHtml)[0],
        frArticle: getArticleRoot(frenchHtml)[0],
        enMain: getMainRoot(englishHtml)[0],
        frMain: getMainRoot(frenchHtml)[0]
      };

      const hasAllParts = Object.values(page).every(Boolean);

      if (hasAllParts) {
        if (critical) warnings.push(...runCriticalChecks(page));
        if (moderate) warnings.push(...runModerateChecks(page));
      }
    }

    if (minor) {
      for (const [html, language] of [[englishHtml, "EN"], [frenchHtml, "FR"]]) {
        for (const w of checkHeaderQuality(html, language)) {
          warnings.push({ severity: "minor", check: "header-style", ...w });
        }
      }
    }

    warnings.sort((a, b) =>
      SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
      LANGUAGE_ORDER[a.language] - LANGUAGE_ORDER[b.language] ||
      (a.line || 0) - (b.line || 0)
    );

    result.warnings = warnings;
  } catch (error) {
    result.status = "error";
    result.error = error.message;
  }

  return result;
}


module.exports = {
  DEFAULT_RSS_URL,
  DEFAULT_MAX_AGE_DAYS,
  getRecentReleases,
  analyzeRelease
};
