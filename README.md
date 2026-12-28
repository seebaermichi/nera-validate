# @nera-static/validate

[![Test](https://github.com/seebaermichi/nera-validate/actions/workflows/test.yml/badge.svg)](https://github.com/seebaermichi/nera-validate/actions/workflows/test.yml)
[![npm version](https://img.shields.io/npm/v/@nera-static/validate)](https://www.npmjs.com/package/@nera-static/validate)

Validate a [Nera](https://github.com/seebaermichi/nera) site **the way the build
sees it** — before you publish, and before Nera silently drops a page.

📖 **Documentation:** [nera.js.org](https://nera.js.org)

Nera fails quietly by design: a page missing `layout` is skipped with no message,
an unresolved `include` surfaces late, malformed YAML is easy to miss. This
package surfaces those up front, and it resolves layouts and includes through the
**same layered theme/view resolver the generator uses** (imported from
`@nera-static/core`), so "valid here" means "will build there."

## CLI

```bash
npx @nera-static/validate     # or `nera validate` via the Nera CLI
```

Exits `1` if there are any errors (warnings alone do not fail), so it works as a
pre-publish or CI gate.

```bash
npx @nera-static/validate --output   # or `nera check`: the built public/ instead
```

`--output` runs the second pass, over the **built** site (see
[Checking the built output](#checking-the-built-output)). Build first; without a
`public/` folder it stops with "run `nera build` first". Same exit code: `1`
only when a finding has the level `error`.

```bash
npx @nera-static/validate --output --external   # also request the links to other sites
```

`--external` needs `--output` and prints a second report, which never changes
the exit code (see [External links](#external-links)). Without it, nothing here
uses the network.

## Library

```js
import { validateSite, hasErrors } from '@nera-static/validate'

const results = validateSite({ cwd: process.cwd() })
if (hasErrors(results)) process.exit(1)
```

`validateSite` is pure and read-only — it renders nothing and writes nothing. The
Nera CLI (`nera validate`) and the Nera Pro platform both call it, so they agree
on what "valid" means.

### Never reading outside the site: `root`

```js
validateSite({ cwd: checkout, root: checkout })   // root defaults to cwd
```

`validateSite` and `validateOutput` open and probe no file outside `root`
(default: `cwd`). A path that leads out of it — a page's `layout: ../../x.pug`,
an `include ../../../shared/x` or `include /../x`, a local `theme:` (or
`NERA_THEME`) outside, a `folders.<key>` in `config/app.yaml` outside, or a
symbolic link to a file or folder outside — is one `path-outside-root` error,
and the file is never opened. The message quotes the value as written, never
the resolved path or anything read from it, and names the file and line where
the path is set (the page's `layout` line, the include line, the `theme:` or
`folders.<key>` line), or the link itself. An outside folder is reported once
and then skipped. A hosted run (Nera Pro, the MCP server) passes the checkout
of the user's repository, so a site cannot make the validator reveal whether a
file of the server exists. A theme installed as a package is trusted as a
second root, so an `npm link`ed or hoisted theme keeps working. `ignore:` in
`config/validate.yaml` cannot silence the rule.

On a server that trust is wrong: Node looks for a package in every
`node_modules` above the checkout and in its global folders, which are the
server's, not the site's. Turn it off there:

```js
validateSite({ cwd: checkout, root: checkout, trustPackageTheme: false })
```

With `trustPackageTheme: false` (default `true`; `validateOutput` takes it too)
a theme package must lie inside `root` as well, its `views/` included. It is
looked up only in the `node_modules` folders inside `root`. One that is not
found there is one `path-outside-root` error at the `theme:` line (without a
line when `NERA_THEME` names it): installed above `root`, linked out of it, no
package name (`@acme/../../../outside`, an absolute path) — or not installed at
all, which is `theme-unresolved` without the option. The validator does not
tell these apart, since that would take the lookup outside. `validateOutput`
leaves the finding to `validateSite` and reads nothing of such a theme. A local
theme (`./my-theme`) is checked the same with or without the option.

### Result shape

```js
{ file: 'pages/index.md', line: 2, severity: 'error', rule: 'layout-unresolved',
  message: 'layout "pages/missing.pug" not found in views or theme — looked for ' +
    'theme/views/pages/missing.pug, ' +
    'node_modules/@nera-static/theme-docs/views/pages/missing.pug; ' +
    'create theme/views/pages/missing.pug, or fix `layout` to name an existing template' }
```

`severity` is `'error'` or `'warning'`; `line` is 1-based or `null`. Every
`message` is one line: what is wrong, the offending value, and — after ` — `
or a `; ` — what to do about it, so it is actionable without this README.

### Checks

| rule | severity | meaning |
|---|---|---|
| `yaml-parse` | error | `config/app.yaml` or a page's frontmatter does not parse |
| `theme-unresolved` | error | a configured `theme:` cannot be resolved |
| `folder-type` | error | a `folders.<key>` in `config/app.yaml` is no string (empty, a number, a list) — the build would fail with `ERR_NERA_FOLDER_INVALID`; at the `folders.<key>` line, with core's message, once per key |
| `layout-missing` | warning | a page has no `layout` — the build would skip it (not reported for `type: stack` pages or `add_to_page` sections); on line 1, the opening `---`, when the page has frontmatter |
| `layout-unresolved` | error | the `layout` does not resolve in the view/theme chain |
| `date-invalid` | warning | a page's `createdAt`, `date`, `datePublished`, `published`, `updated`, `updatedAt`, `lastmod` or `dateModified` does not read as a date (`25.10.2026`, `2026-13-45`, `2026-02-30`) — the build would order and print the page by a bogus date, and sitemap, feed and structured-data drop it; write `YYYY-MM-DD`. A boolean is skipped (`published: false` is a draft flag), except under `createdAt` and `date` |
| `page-data-type` | error | a page's `page_data` (`@nera-static/plugin-page-data`) is neither a data file name nor a list of names, or a list entry is no name |
| `page-data-missing` | error | a name in `page_data` matches no `<data folder>/<name>.yaml` (nor `.yml`), or points outside the data folder (`..`, a leading `/`) — the page would build without that data; at the page's `page_data` line |
| `page-data-invalid` | error | a data file named in `page_data` is not valid YAML or cannot be read; at the data file and the parser's line, once per file |
| `page-data-language` | warning | on a site with two or more languages (`lang` plus the keys of `translations` in `config/app.yaml`), a language map in a named data file — a map whose keys are all site languages — lacks one of them (or holds `null` for it), so the plugin falls back to `app.lang`; once per data file, field path (`themes[].audience`) and language, at the first such map |
| `cms-yaml-unreadable` | warning | Nera Pro ignores `config/cms.yaml` whole: it is not valid YAML, has no mapping at the top level, is a symbolic link or is no file |
| `cms-yaml-ignored` | warning | Nera Pro ignores one key or value in `config/cms.yaml` (an unknown key or type, a `folder` outside `pages/`, a `default` that does not fit its `type`, an alias without an anchor, a `version` other than `1`); at its line, once per key or value |
| `cms-yaml-layout-missing` | warning | a page type key in `config/cms.yaml` names no template in the site's or the theme's views, and is no `folder:` key |
| `include-unresolved` | error | an `include`/`extends` in the pug graph does not resolve |
| `theme-shadowed` | warning | a `nera new` starter template hides the configured theme's file of the same name |
| `path-outside-root` | error | a `layout`, an `include`/`extends`, a local theme, a configured folder or a symbolic link leads outside `root` (default: the site folder) — it is not read; with `trustPackageTheme: false` also a theme package that is not found inside `root`; see [`root`](#never-reading-outside-the-site-root). `ignore:` cannot silence it |

**Pages are read as the build reads them.** The pages folder is walked and
each page's frontmatter split and parsed with the same rules as
`@nera-static/core`: the block runs from a `---` first line to the next line
that is exactly `---` (or to the end of the file), a repeated key takes the
last value, and `<<` merge keys work. Files and folders whose name starts with
a dot (`pages/.drafts/`) are skipped, since the build never renders them.
Dates are the one difference: `date-invalid` sees the text as written, so it
catches `2026-13-45` and `2026-02-30`, which a YAML timestamp would roll over.

**`page-data-*`.** `@nera-static/plugin-page-data` only warns at build time,
so a typo in `page_data: themse` would ship a page without its data and exit
code 0. These checks read the plugin's settings the way it does: the data
folder is `folders.data` in `config/app.yaml` (default `data`), the
frontmatter key is `frontmatter_key` in `config/page-data.yaml` (default
`page_data`). A site whose pages never set the key reads no data file and gets
no finding.

**`cms-yaml-*`.** `config/cms.yaml` is the optional editing schema for
[Nera Pro](https://nera-pro.app): labels, help texts, types and default
values for a site's fields, described in [the cms.yaml reference](https://nera.js.org/docs/cms-yaml.html).
The build ignores the file, so a mistake in it never breaks a site and every
finding is a warning. The file is read with the reader Nera Pro uses, always
from `config/cms.yaml`. While the configured theme does not resolve,
`cms-yaml-layout-missing` stays silent, since the theme could hold the
template. A site without the file gets no finding.

**`theme-shadowed`.** A site's own views win over its theme's, file by file —
that is how you override one theme template. But `nera new` scaffolds
`theme/views/layouts/layout.pug` and `theme/views/pages/default.pug`, the same
names a theme uses, so after installing a theme those starter files keep
hiding it and the build looks unthemed. The check fires only for files that
still carry the `//- nera:scaffold-default` line `nera new` writes into them;
any other same-named file is a deliberate override and is left alone. Delete
the starter file to use the theme's, or remove the marker line to keep it.
Sites scaffolded before `@nera-static/nera` 1.1.0 have no marker and are not
checked.

### Reading `config/cms.yaml`

```js
import { readCmsDeclaration, CMS_FIELD_TYPES } from '@nera-static/validate'

const declaration = readCmsDeclaration(siteDir)
// null without the file, else
// { version: 1,
//   page_types: [{ page_type, label, folder, fields: [{ name, label, help, type, default, entries }] }],
//   warnings: [{ line, message }] }
```

The reader behind the `cms-yaml-*` rules, for tools that work with the
declaration itself. It never throws on a broken file: `page_types` is then
`null` and `warnings` says why. Every attribute the file does not give is
`null`, and `page_types`, `fields` and `entries` keep the order of the file. A
field's `default` is the value a new page starts with: a text, a number, a
boolean or a list of those, never converted, and a date as the text
`YYYY-MM-DD`. Test it against `null`, since `false`, `0`, `''` and `[]` are
declared values. The reader follows no symbolic link out of the site.
`CMS_FIELD_TYPES` lists the types a field can declare.

### Ignoring paths

Some Markdown files have no `layout` on purpose — content fragments another
page pulls in, drafts — and `layout-missing` would warn about each of them on
every run. Two kinds of page are the exception and need no entry, whether or
not their plugin is installed: a page whose frontmatter sets exactly
`type: stack` (the sections `@nera-static/plugin-stacks` collects), and a page
whose frontmatter sets `add_to_page` to a non-empty value (the sections
`@nera-static/plugin-one-page` merges into another page; when
`config/one-page.yaml` renames the key with `property_name`, that key counts
instead). Neither gets `layout-missing`. List the others under `ignore` in
`config/validate.yaml`:

```yaml
ignore:
  layout-missing:
    - pages/*/references        # a folder: everything below it
    - pages/de/blog/drafts
    - pages/en/notes.md         # a single file
```

Paths are relative to the site root; `*` stands for one whole folder name
(`pages/*/references` covers every language), and a folder covers everything
below it. `ignore` works for any rule id, in this pass and in
`validateOutput` (paths under `public/` there). A path starting with `/` or
containing `..`, or a value that is not a list, is reported as
`config-invalid` and ignored; a `validate.yaml` that does not parse is a
`yaml-parse` error.

## Checking the built output

```js
import { validateOutput, hasErrors, formatOutputResults } from '@nera-static/validate'

const results = validateOutput({ cwd: process.cwd() })   // reads public/
console.log(formatOutputResults(results))
```

`validateSite` reads the sources;
`validateOutput({ cwd, dir = 'public', root = cwd, trustPackageTheme = true })`
reads what the build produced — the HTML, CSS and JavaScript in `public/` — and
looks for broken links and images, and for accessibility, privacy, legal-notice
and structured-data problems a parser can decide.
Plugin hooks never see the finished page (the layout's `<html lang>`, navigation,
footer, loaded scripts and fonts), which is why this lives here and not in a
plugin. It is read-only and throws "run `nera build` first" when the folder is
missing or holds no HTML.

Like `validateSite` it reads nothing outside
[`root`](#never-reading-outside-the-site-root): an output `dir` outside it (or
a `public/` that is a symbolic link out) is the one `path-outside-root`
finding, with no "build first" error; a built HTML, CSS or JavaScript file, a
source page or a config file (`validate.yaml`, `canonical-links.yaml`) that
links out is reported at the link and left unread.

**These are hints, not legal advice.** A message names what was found ("loads
Google Fonts from fonts.googleapis.com — a third-party request that sends
the visitor's IP address"), never a verdict. Automated checks find only part of the
accessibility problems — about a third of WCAG failures is the usual estimate;
contrast, visible focus, target size and reflow need a real browser and are not
checked. A clean run is not proof of compliance, which is why
`formatOutputResults` (and `nera check`) end every report with that reminder.
Whether a law applies to a site, and whether its legal texts are correct, is
not something a validator can tell.

Results have the same shape as `validateSite`'s, plus:

- `source` — the page behind an output file (`public/de/impressum.html` ←
  `pages/de/impressum.md`), when there is one. Tag pages and other
  plugin-generated output, CSS and JavaScript have none.
- `files` — on a collapsed finding. A problem in a layout repeats on every page;
  an identical finding (same rule and message) on two or more files is reported
  once, at the first file, with "(on N pages, e.g. …)" in the message and every
  occurrence listed under `files`.

Every rule is a **warning** by default, so `nera check` exits `0` until you
promote a rule to `error`. Opt-in rules are `off` until you enable them. Rule ids
are stable.

### Links

| rule | finds | default |
|---|---|---|
| `link-broken` | a link (`<a>`, `<area>`) to a page or file of this site that the build does not hold | warning |
| `link-anchor` | a link to a jump target (`#contact`, `/about.html#team`) when the target page has no element with that `id` (or `<a name>`). An empty `#`, `#top` and text fragments (`#:~:text=…`) are fine, and a dead skip link is left to `a11y-skip-link` | warning |
| `link-image` | an `<img>` (`src`, `srcset`) or a `<source srcset>` in a `<picture>` that names a file of this site that the build does not hold | warning |
| `link-language` | on a site whose pages have two or more `<html lang>` languages, a link to a page in another language, such as `/#contact` on an English page when `/` is German. A link that announces the change with `hreflang`, or has the target's `lang`, is fine | warning |
| `link-external` | a link to another site that is broken or not confirmed; only with `--external`, see [External links](#external-links) | warning |

A link is looked up the way a static host serves it: `/x` is `x`, `x.html` or
`x/index.html`, and `/x/` is `x/index.html`. Upper and lower case count, also on
macOS and Windows. `base_path`, a `<base href>`, query strings and encoded paths
are understood, and an absolute URL with [the site's own
host](#the-sites-own-host) is checked like a relative one. `mailto:`, `tel:`,
`data:` and other schemes are skipped.

**Paths your host adds after the build** (a redirect in Netlify's `_redirects`,
a demo copied in by the deployment) are not in `public/`, so `link-broken`
and `link-image` report links to them. List those paths:

```yaml
# config/validate.yaml
links:
  allowed_paths: [/themes/blog]
```

A path starts with `/`, is written without `base_path` and covers itself and
everything below it: `/themes/blog` covers `/themes/blog/plain/`, not
`/themes/blogger`. A page that is in `public/` is checked as usual, also below
such a path.

### External links

```js
import { checkExternalLinks, formatExternalResults } from '@nera-static/validate'

const links = await checkExternalLinks({ cwd: process.cwd() })
console.log(formatExternalResults(links))
```

`checkExternalLinks` requests the links to other sites; `--external` runs it
after the output pass. It takes `cwd`, `dir`, `root` and `trustPackageTheme` like
`validateOutput`, and throws without a build. Every finding is a
`link-external` warning with two extra fields, the requested `url` and a
`status`:

| `status` | when | what to do |
|---|---|---|
| `broken` | the server answers 404 or 410, or the host name does not exist | fix or remove the link |
| `not-confirmed` | any other status from 400 up (401, 403, 429, 500, …), no answer in time, or a failed request | open it in a browser: many sites refuse automated requests to pages that work |

When no external link gets an answer at all, a host name that was not found is
`not-confirmed` too, since the machine is probably offline.

- **Requests.** One `GET` per URL, however many pages link to it, without the
  `#fragment`; redirects are followed and the body is not read. The user agent is
  `nera-validate (link checker)`, and the site is not named.
- **Limits.** `concurrency` (default `8`) requests run at a time, and each may
  take `timeout` milliseconds (default `10000`), redirects included.
- **Never a failed build.** Another site's server must not decide about yours,
  so the level `error` counts as `warning`. `link-external: off`, `ignore` and
  `validate_ignore` apply before anything is requested.
- **`fetch`** replaces the global `fetch` for every request, for a proxy or
  for tests.

**On a server that checks sites of others, pass your own `fetch` or do not call
this.** It requests whatever address a page names, including `localhost` and
addresses in your internal network, and follows redirects there. The `fetch` you
pass must refuse those, also after a redirect.

### Accessibility — WCAG 2.2 AA where machine-decidable

| rule | finds | WCAG | default |
|---|---|---|---|
| `a11y-html-lang` | `<html>` without a non-empty `lang` | 3.1.1 | warning |
| `a11y-title` | missing or empty `<title>` | 2.4.2 | warning |
| `a11y-h1` | not exactly one `<h1>` | 1.3.1 (best practice) | warning |
| `a11y-heading-skip` | a heading level jump down (`h2` → `h4`) | 1.3.1 | warning |
| `a11y-img-alt` | `<img>` without `alt` (`alt=""` is fine: decorative) | 1.1.1 | warning |
| `a11y-form-label` | a form field with no label, `aria-label` or `aria-labelledby` | 1.3.1, 4.1.2 | warning |
| `a11y-link-name` | a link with no text, label or `img[alt]` inside | 2.4.4, 4.1.2 | warning |
| `a11y-main` | no `<main>`, or more than one | 1.3.1 | warning |
| `a11y-skip-link` | the first focusable element is not a same-page link to an existing `id` | 2.4.1 | warning |
| `a11y-nav-name` | more than one `<nav>`, and one is unnamed | 1.3.1 | warning |
| `a11y-duplicate-id` | an `id` used twice in one page | 4.1.2 | warning |
| `a11y-viewport-zoom` | a viewport that blocks zoom (`user-scalable=no`, `maximum-scale` < 2) | 1.4.4 | warning |
| `a11y-link-lang` | a link with `hreflang` but no matching `lang` (the language switch) | 3.1.2 | opt-in |
| `a11y-target-blank` | `target="_blank"` links | 3.2.5 (AAA) | opt-in |
| `a11y-reduced-motion` | CSS with `scroll-behavior: smooth` or `animation` but no `prefers-reduced-motion` query | 2.3.3 (AAA) | opt-in |

### Privacy — DSGVO, TDDDG

| rule | finds | law | default |
|---|---|---|---|
| `privacy-third-party` | a resource (script, stylesheet, font, image, iframe, embed, object, media and its tracks, CSS `url()`/`@import`) loaded from another host than the site's own — the host receives the visitor's IP address. Specific messages for Google Fonts, YouTube, Vimeo, Google Analytics / Tag Manager and maps; for a script, iframe, embed, object or media element the message also suggests gating it with `data-consent`. Plain links are not resources, and neither is consent-gated markup (see [Consent-gated resources](#consent-gated-resources)). | Art. 6 DSGVO | warning |
| `privacy-consent-leak` | an element marked `data-consent` that still loads on page view: a script the browser runs as JavaScript, or a live `src`, `data`, `poster`, `srcset` or `srcdoc` on gated media or its `<source>`/`<track>` — on any host, your own included | § 25 TDDDG | warning |
| `privacy-insecure` | an `http://` resource or form action | Art. 32 DSGVO | warning |
| `privacy-storage` | a site-owned script touching `document.cookie`, `localStorage`, `sessionStorage` or `indexedDB` — confirm it is strictly necessary | § 25 TDDDG | opt-in |

### Legal notice — DDG, MStV

| rule | finds | law | default |
|---|---|---|---|
| `legal-imprint-link` | a page with no link to the imprint | § 5 DDG | warning |
| `legal-privacy-link` | a page with no link to the privacy policy | Art. 13 DSGVO | warning |
| `legal-outdated-law` | the imprint or privacy page cites a superseded law: TMG (→ DDG), TTDSG (→ TDDDG), § 55 RStV (→ § 18 MStV) | DDG, TDDDG, MStV | warning |

`legal-outdated-law` reads the legal pages only, never the whole site — a blog
post may mention the TTDSG on purpose.

### Search engines — structured data

| rule | finds | reference | default |
|---|---|---|---|
| `seo-jsonld` | a `<script type="application/ld+json">` block that is empty or not valid JSON (at the line of the parse error), or whose top-level object — or an item of its top-level array — has no `@context` | [JSON-LD 1.1](https://www.w3.org/TR/json-ld11/) | warning |

A broken block is invisible in the browser, and search engines ignore it
whole. The block's text is parsed as written: `<script>` content is never
HTML-decoded, and the `\u003c` escapes `@nera-static/plugin-structured-data`
writes are JSON's own. Whether the types and properties are valid schema.org is
not checked.

### Configuration: `config/validate.yaml`

Optional; a missing file means the defaults above.

```yaml
rules:
  a11y-img-alt: error        # promote: fails `nera check` and `nera build --check`
  a11y-target-blank: warning # enable an opt-in rule
  a11y-skip-link: off        # disable
  link-external: off         # `--external` requests nothing
legal:
  imprint:                   # per language, the page every page must link to
    de: /de/impressum.html
    en: /en/imprint.html
  privacy:
    de: /de/datenschutz.html
    en: /en/data-protection.html
privacy:
  allowed_hosts:             # third-party hosts you have accounted for
    - cdn.example.org
links:
  allowed_paths:             # paths your host adds after the build
    - /themes/blog
ignore:                      # rule id → paths it stays silent on
  a11y-h1: [public/tags]
```

`ignore` is described under [Ignoring paths](#ignoring-paths), `links` under
[Links](#links). A legal path is matched with and without `base_path`.

A level other than `error`, `warning` or `off`, a legal or allowed path not
starting with `/`, or a URL instead of a host name is reported as
`config-invalid` and ignored. Rule ids this version does not know are ignored
silently.

To silence rules on one page, list them in its frontmatter:

```yaml
---
layout: pages/default.pug
validate_ignore: [a11y-h1]
---
```

`validate_ignore` applies to that page's output file. CSS and JavaScript files
have no page behind them; switch their rules in `config/validate.yaml`.

### The site's own host

`privacy-third-party` needs to know which host is yours. It reads `origin` from
`config/app.yaml`, else `app_origin` from `config/canonical-links.yaml` — the
same value `@nera-static/plugin-canonical-links` uses; the host counts with and
without `www.`. With neither set, only relative URLs are the site's own, and
every absolute resource URL is reported by its host.

### Consent-gated resources

The output pass reads the markup of
[`@nera-static/plugin-consent`](https://www.npmjs.com/package/@nera-static/plugin-consent),
not the package: it works with hand-written markup in the same form, too. A
resource gated that way is not loaded on page view, so it gives no finding:

- a `<script type="text/plain" data-consent="…">`, inline or with `data-src` —
  more generally, any `<script>` whose `type` (or, without `type`, legacy
  `language`) is not JavaScript is skipped;
- an `<iframe>`, `<embed>`, `<object>`, `<video>` or `<audio>` with
  `data-consent` whose loading attributes are renamed to `data-consent-src`,
  `data-consent-data`, `data-consent-poster` or `data-consent-srcset` (on its
  `<source>`/`<track>` children too).

Markup that carries `data-consent` but still loads is what
`privacy-consent-leak` reports, naming the attribute to rename. Images,
`<link>`s and CSS are not gated by the plugin and are read as before.

### Finding the legal pages: German and English only

Without `legal.*` config, `legal-imprint-link` and `legal-privacy-link` look for
a link whose text (or `aria-label`) contains *Impressum*, *Imprint* or *Legal
notice*, and *Datenschutz*, *Privacy* or *Data protection*. That heuristic runs
only on pages whose `<html lang>` is German or English (or missing). Pages in any
other language are checked only when `legal.imprint.<lang>` /
`legal.privacy.<lang>` names their page — set it for a Spanish *Aviso legal*,
for example. The same pages are what `legal-outdated-law` reads.

## Requirements

Node.js 22.12 or later.

## License

MIT
