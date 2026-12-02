# RCMP news: EN/FR comparison (browser GUI)

A browser front end for `compare-rcmp-news-rss-en-fr.js`. The comparison logic is the
original script's (in `compare.js`); only the console output was replaced by a web page.

Install Node.js on your computer (https://nodejs.org/en/download).

## Run

```
npm install
npm start
```

Then open http://127.0.0.1:3000/ and press **Run check**. Requires Node 18 or newer.
Set a different port with `PORT=4000 npm start`.

## Switches on the page

The HTML structure comparison (tag by tag, English vs French) always runs. Three switches
turn groups of extra checks on or off, from most to least important:

**Critical** (on by default)
1. Missing image alt text
2. Missing image caption (`<figcaption>`, or an element with a "caption" class next to the image)
3. French image alt text / caption identical to the English one (images are paired by file name, then by position)
4. Improper header order (e.g. `<h1>` followed by `<h3>`)
5. Bullet characters (`•`, `·`, `-`, `*` …) at the start of a line instead of `<ul><li>`
6. A French link identical to the English page's link must be followed by a disclaimer containing "anglais"

**Moderate** (on by default)
1. Extra line breaks (3+ `<br>`, empty `<p>`, `<br>` at the end of a paragraph)
2. Two `<br>` used as paragraph spacing instead of `<p>`
3. Different number of paragraphs in English and French
4. Underlined text (`<u>`, `text-decoration: underline`, class "underline"); use bold instead

**Minor** (off by default)
- Minor formatting tags are included in the structure comparison: `<abbr> <em> <i> <strong> <b> <u> <s>
  <small> <mark> <cite> <q> <dfn> <del> <ins> <sup> <sub>` (when off they are ignored; tags nested inside them are still compared)
- Header punctuation (trailing period) and title-case warnings

## Dependencies

Only the two the original script already used: `cheerio` and `fast-xml-parser`.
The server uses Node's built-in `http` module. The page is one HTML file with plain
JavaScript (no framework, no build step).

## Notes

- Results appear as each release finishes (3 releases are checked at a time).
- The server only listens on 127.0.0.1 and refuses to download from localhost or private-network addresses.
- The RSS URL and the number of days are editable on the page; the defaults match the script.
