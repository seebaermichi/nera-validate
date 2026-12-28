# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.18.1] - 2026-12-28

### Fixed

-   An alias in `config/cms.yaml` with no anchor of that name above it, such
    as `label: *titel` for `&title`, is named in a `cms-yaml-ignored` warning
    at its line. It was read as "not set" without a word.

## [1.18.0] - 2026-12-28

### Added

-   A field in `config/cms.yaml` can declare `default:`, the value a new page
    starts with in Nera Pro. `readCmsDeclaration()` returns it as `default` on
    every field, `null` when the file gives none; `false`, `0`, `''` and `[]`
    are declared values. A default that does not fit the field's `type`, such
    as `"true"` for a `boolean` or `2026-02-30` for a `date`, is dropped with
    a `cms-yaml-ignored` warning at its line, and so is one on a list of
    objects. Without a `type`, a plain value or a list of plain values counts.
    Until now the key was reported as unknown. The format stays version 1, and
    existing files read as before.

## [1.17.0] - 2026-12-27

### Added

-   Four rules in `validateOutput` for where links and images of the built
    site lead, all warnings, none of them using the network:
    `link-broken` (a link to a page or file the build does not hold),
    `link-anchor` (a jump target such as `#contact` that the target page does
    not have), `link-image` (an `<img>` or `<picture>` file that is missing)
    and `link-language` (a link into another language without `hreflang`, on a
    site with two or more languages). `rules:`, `ignore:` and
    `validate_ignore` work as for every other rule. `nera check` reports them
    too, so a site can see new warnings after the update; the exit code stays
    `0` unless you set one to `error`.
-   `checkExternalLinks()`, an async function that requests every link to
    another site once and returns `link-external` warnings with a `url` and a
    `status`: `broken` (404, 410, unknown host) or `not-confirmed` (any other
    error status, a timeout, a failed request). Only this function uses the
    network, and only when called.
-   `nera-validate --output --external` prints those results as a report of
    their own after the normal one, broken and not confirmed links apart. They
    never change the exit code. `formatExternalResults()` is the formatter.
-   `links.allowed_paths` in `config/validate.yaml`: site paths the host adds
    after the build, such as a redirect or a demo copied in by the deployment.
    `link-broken` and `link-image` accept such a path and everything below it.

### Fixed

-   On a site with `base_path`, `legal-imprint-link` and `legal-privacy-link`
    no longer warn on every page although the page set under `legal.imprint`
    or `legal.privacy` is linked, and `legal-outdated-law` finds the legal
    pages there. The path may be written with or without `base_path`.
-   `nera-validate` prints a long report whole into a pipe. It exited before
    the output was written, which cut the report off after 64 KiB.

## [1.16.1] - 2026-12-25

### Fixed

-   `date-invalid` no longer reports a boolean under `datePublished`,
    `published`, `updated`, `updatedAt`, `lastmod` or `dateModified`:
    `published: false` is a draft flag, not a mistyped date, and the build
    skips it too. A boolean under `createdAt` or `date` still warns, and so
    does a quoted `"false"`.

## [1.16.0] - 2026-12-25

### Added

-   `validateSite` and `validateOutput` take `trustPackageTheme` (default
    `true`). With `false`, a theme installed as a package must lie inside
    `root` too: it is looked up only in the `node_modules` folders inside
    `root`, and a theme that is not found there (installed above `root`,
    linked out of it, not installed, or a spec such as
    `@acme/../../../outside` or an absolute path) is one `path-outside-root`
    error at the `theme:` line. For a validator on a server, where a
    `node_modules` above the checkout is not the site's. Without the option
    nothing changes, so `npm link`ed and hoisted themes keep working.

### Changed

-   Requires `@nera-static/core` `^4.24.0`, the first version that knows
    `trustPackageTheme`; an older one would ignore it.

## [1.15.0] - 2026-12-24

### Added

-   Three rules for `config/cms.yaml`, the optional editing schema for Nera Pro
    (https://nera.js.org/docs/cms-yaml.html), all warnings, since the build
    ignores the file:
    `cms-yaml-unreadable` when Nera Pro ignores the file whole (no valid YAML,
    no mapping at the top level, a symbolic link, no file),
    `cms-yaml-ignored` for each key or value Nera Pro ignores, at its line, and
    `cms-yaml-layout-missing` for a page type key that names no template in the
    site's or the theme's views and is no `folder:` key. `ignore:` in
    `config/validate.yaml` silences them like any other rule. A site without
    the file gets no finding.
-   `readCmsDeclaration(siteDir)`, the reader behind these rules, and
    `CMS_FIELD_TYPES`, the types a field can declare, for tools that work with
    the declaration itself.

## [1.14.0] - 2026-12-20

### Added

-   The rule `folder-type` (error): a `folders.<key>` in `config/app.yaml`
    that is no string (`views:` left empty, `views: 3`, `views: [a]`) is
    reported at its line with core's message, once per key. The build fails
    on such a value with `ERR_NERA_FOLDER_INVALID`; `validateSite` used to
    crash on it (core ≤ 4.22.0) or pass it silently (core 4.23.0).
    `validateOutput` no longer throws on such a site and leaves the finding
    to the source pass.

### Changed

-   Requires `@nera-static/core` `^4.23.0`, which falls back to the default
    folder and lists the value in `folderErrors` instead of throwing.

## [1.13.0] - 2026-12-10

### Added

-   A `root` option for `validateSite({ cwd, root })` and
    `validateOutput({ cwd, dir, root })`: nothing outside `root` is opened or
    probed. A hosted run (Nera Pro, the MCP server) passes the checkout of the
    user's repository, so a site cannot make the validator reveal whether a
    file of the server exists or quote its lines.
-   The rule `path-outside-root` (error): a page's `layout`, an
    `include`/`extends` (also `include /../x`), a local `theme:` or
    `NERA_THEME`, a `folders.<key>` in `config/app.yaml`, an output `dir`, or
    a symbolic link to a file or folder (a page or any other file in the
    pages folder, a data file, a config file such as `app.yaml` or
    `theme.yaml`, a template, a built HTML, CSS or JavaScript file) that leads
    outside `root`, also below a folder link that stays inside.
    The message quotes the value as written, never the resolved path or
    anything read, at the file and line where the path is set, or at the link.
    An outside folder is reported once and then skipped; an output `dir`
    outside is the only finding of `validateOutput`, with no "build first"
    error. A theme installed as a package is trusted as a second root, so an
    `npm link`ed or hoisted theme keeps working. `ignore:` in
    `config/validate.yaml` cannot silence the rule.

### Changed

-   `root` defaults to `cwd`, so `nera validate`, `nera check` and
    `nera build --check` check every site against its own folder. A site that
    reaches outside it on purpose now gets a `path-outside-root` error: a local
    `theme: ../shared`, an `include ../../shared/x`, a `public/` (or another
    folder) that is a symbolic link to a deploy location outside the site.
    Move the file or folder into the site, or install the shared theme as a
    package.
-   Requires `@nera-static/core` ^4.22.0 (its `root` option for
    `resolveSiteModel` and `resolveTheme`, `ERR_NERA_OUTSIDE_ROOT`) and
    `@nera-static/plugin-utils` ^1.14.0 (`isInsideReal` and
    `walkFiles({ within, onSkip })`).
-   The pages folder is listed as core lists it: a folder link that stays
    inside the site is followed, so the pages below it are checked too.

## [1.12.0] - 2026-12-07

### Changed

-   `layout-missing` no longer warns on a `@nera-static/plugin-one-page`
    section: a page whose frontmatter sets `add_to_page` (or the key
    `property_name` in `config/one-page.yaml` names) to a non-empty value is
    merged into another page and has no `layout` on purpose, like a
    `type: stack` page. It needs no `ignore:` entry any more, whether or not
    the plugin is installed. A page with that key and a `layout` is checked
    like any other.

## [1.11.0] - 2026-12-01

### Changed

-   `date-invalid` reads a date with `toDate` from
    `@nera-static/plugin-utils/dates`, the parser sitemap, feed and
    structured-data use, instead of `new Date()`. It now also warns on a day
    that does not exist (`2026-02-30`, quoted or unquoted, which `new Date()`
    rolled over into March), a month without a day (`2026-09`), a number
    (`date: 2026`) and a locale or RFC 2822 string (`Oct 1, 2026`), all of
    which the plugins drop.
-   `date-invalid` checks every key the plugins read a page's date from:
    `createdAt`, `date`, `datePublished`, `published`, `updated`, `updatedAt`,
    `lastmod` and `dateModified` (before: `createdAt` and `date`). Message and
    severity are unchanged.

## [1.10.0] - 2026-11-28

### Changed

-   Pages are read as `@nera-static/core` reads them: the frontmatter is split
    with `splitFrontmatter` and parsed with `FRONTMATTER_OPTIONS` from
    `@nera-static/plugin-utils` (without the timestamp tag, so `date-invalid`
    still sees the text as written). A repeated key takes the last value and
    `<<` merge keys work, as in the build; both were reported before.
-   The pages folder is walked like core walks it: files and folders whose name
    starts with a dot (`pages/.drafts/`) are no longer checked, since the build
    never renders them, and symlinked folders are followed (with loop
    protection) instead of skipped.
-   The closing fence is a line that is exactly `---`, as in core. A `----`
    line is YAML, not a fence. A `--- ` line (trailing space) now gives
    `yaml-parse`, since YAML reads it as the start of a second document, as the
    build does. A fence that is never closed parses the rest of the file as
    YAML, as the build does, instead of counting as no frontmatter.
-   `config/page-data.yaml` and `config/canonical-links.yaml` are read with the
    shared plugin config loader, the parser and path rule the plugins use, and
    the site's own host resolves with `resolveOrigin`, as in the plugins that
    read `app_origin`. Generic helpers (value checks, site languages,
    path containment, the file walk) come from `@nera-static/plugin-utils`
    subpath exports instead of local copies; `@nera-static/plugin-utils`
    `^1.9.0` is a new dependency.
-   `CHANGELOG.md` ships in the package.

## [1.9.0] - 2026-11-27

### Added

-   Source rules for the data files a page names with `page_data:`
    (`@nera-static/plugin-page-data`, which only warns at build time):
    `page-data-type` (error) when the value is neither a name nor a list of
    names, `page-data-missing` (error) when a name matches no
    `<data folder>/<name>.yaml` nor `.yml`, or points outside the data folder,
    both at the page's `page_data` line, and `page-data-invalid` (error) when a
    named data file is not valid YAML or cannot be read, at the data file and
    the parser's line, once per file. The data folder is `folders.data` in
    `config/app.yaml` (default `data`), the key `frontmatter_key` in
    `config/page-data.yaml` (default `page_data`), as the plugin reads them; a
    site whose pages never set the key sees no change.
-   Source rule `page-data-language` (warning): on a site with two or more
    languages, a language map in a named data file (a map whose keys are all
    site languages) lacks one of them or holds `null` for it, so the plugin
    falls back to `app.lang`. Reported once per data file, field path
    (`themes[].audience`) and language, at the line of the first such map.

## [1.8.0] - 2026-11-22

### Added

-   Output rule `seo-jsonld` (warning), the first of a `seo-*` family: every
    `<script type="application/ld+json">` in the built output must parse as
    JSON and name its `@context` — on the top-level object, or on each item of
    a top-level array. An empty block, a parse error (reported at the line of
    the error inside the block, with the parser's message) and a block that
    holds no JSON-LD object are findings too. The text is parsed as written,
    never HTML-decoded; the `\u003c` escapes of
    `@nera-static/plugin-structured-data` are fine. `nera check` and
    `nera build --check` get it without a CLI change, and
    `ignore: { seo-jsonld: […] }` in `config/validate.yaml` silences it like
    any rule. The schema.org vocabulary is not checked.

## [1.7.0] - 2026-10-25

### Added

-   Source rule `date-invalid` (warning): a page whose `date` or `createdAt`
    frontmatter value does not read as a date, such as `25.10.2026` or
    `2026-13-45`. Core passes it on as `meta.createdAt` all the same, so page
    lists, feeds and printed dates order and show the page by a bogus date.
    The finding sits on that key's line. An empty value is no finding (core
    falls back to the file date), and `ignore: { date-invalid: […] }` in
    `config/validate.yaml` silences it like any rule.

### Changed

-   `layout-missing` now reports line 1, the opening `---`, for a page that
    has frontmatter, instead of `null`. A page without frontmatter still
    reports `null`. Tools that place findings by line, such as an editor,
    can now show it inside the page's frontmatter.

## [1.6.2] - 2026-10-23

### Changed

-   Requires `@nera-static/core` 4.18.1, whose theme errors read
    `<what> — <what to do>` with site-relative paths. `theme-unresolved`
    now passes them through unchanged instead of appending its own fix to the
    `views/`-missing case, so every theme message carries its fix exactly once.

## [1.6.1] - 2026-10-22

### Fixed

-   `layout-missing` no longer warns on pages with `type: stack`. Those are
    the sections of `@nera-static/plugin-stacks`, which have no `layout` on
    purpose: the plugin exposes them as `app.stacks` for other pages and
    layouts to embed, and the build does not publish them alone. A stack page
    with a `layout` is still checked like any page. Sites that silenced these
    warnings with an `ignore: { layout-missing: […] }` entry can drop it.

## [1.6.0] - 2026-10-18

### Added

-   Output rule `privacy-consent-leak` (warning): an element marked for
    consent with `data-consent` that still loads on page view — a
    `data-consent` `<script>` the browser runs as JavaScript, a live
    `src`/`data`/`poster`/`srcdoc` on a `data-consent` `iframe`/`embed`/
    `object`/`video`/`audio`, or a live `src`/`srcset` on a `<source>`/
    `<track>` of `data-consent` media. One finding per element, on any host,
    naming the attribute to rename after the markup of
    `@nera-static/plugin-consent`. A third-party leak is also reported by
    `privacy-third-party`. Turn it off with `privacy-consent-leak: off` under
    `rules:` in `config/validate.yaml`.

### Changed

-   The output pass now reads `<embed src>`, `<object data>` and `<track src>`
    as resources, so `privacy-third-party` and `privacy-insecure` report them
    like an `<iframe>` or `<video>`. Sites with such elements may see new
    warnings.
-   `privacy-third-party` adds a consent hint when a host's first use in a
    file is an element `@nera-static/plugin-consent` can gate (`script`,
    `iframe`, `embed`, `object`, `video`, `audio`, and `source`/`track` inside
    `video`/`audio`): gate the element with `data-consent`. Images, `<link>`s,
    `picture > source` and CSS keep the previous message. A host whose first
    use differs between pages now collapses into two findings, one per
    message.

### Fixed

-   A `<script>` the browser never runs is no longer read as a resource:
    `privacy-third-party` and `privacy-insecure` skip a `src` on a script whose
    `type` is not JavaScript (`text/plain`, JSON-LD, an import map, a type with
    parameters), following the HTML spec's rules (case and surrounding
    whitespace ignored, legacy `language` honoured). The consent-gated markup
    of `@nera-static/plugin-consent` (`type="text/plain"` with `data-src`,
    `data-consent-*` attributes on gated `iframe`/`video`/`audio`/`embed`/
    `object`) therefore gives no `privacy-third-party` finding.
    `privacy-storage` uses the same rules for inline scripts.
-   The `yaml-parse` finding for `config/app.yaml` now carries the parser's
    line instead of `line: null`, like the one for frontmatter and
    `config/validate.yaml`. It reads `appConfigErrorLine` from
    `resolveSiteModel`, so `@nera-static/core` is now `^4.18.0`.

## [1.5.0] - 2026-10-16

### Changed

-   `engines.node` is now `>=22.12.0` (was `^20.19.0 || >=22.0.0`), documenting
    the real floor. A site installs validate next to `@nera-static/nera`, which
    brings vite 8, and the npm 10.8.2 bundled with Node 20 crashes in arborist
    (`Cannot read properties of null (reading 'edgesOut')`) on the optional peer
    dependencies of current vite 8 releases, so a fresh site cannot be installed
    there. Node 22.12 bundles npm 10.9, which installs it, and Node 20 is past
    its end of life. Validation finds the same as before.

## [1.4.3] - 2026-10-14

### Changed

-   Updated `htmlparser2` to `^12.0.0` and `domutils` to `^4.0.2` (both now
    ESM-only, Node >= 20.19.0, which matches this package's own floor). The
    output pass parses and queries the built HTML the same way; findings are
    unchanged.

## [1.4.2] - 2026-10-12

### Changed

-   Every message now says what is wrong, where, and what to do, so a
    finding read on its own (`nera validate --json`, `nera check --json`) is
    actionable. `layout-missing` names an example `layout:` and the `ignore`
    entry; `layout-unresolved` and `include-unresolved` list the files looked
    for and the one to create; `yaml-parse` keeps only the parser's first line
    and names the usual fix (frontmatter positions are now file lines);
    `theme-unresolved` and `config-invalid` say how to fix the value; the
    output rules (`a11y-*`, `privacy-*`, `legal-*`) end with a short fix.
    Messages keep their opening words; rule ids, severities, levels, `file`
    and `line` are unchanged.

### Fixed

-   An extensionless `include`/`extends` target that only the theme has
    (`include ../partials/nav`) is no longer reported as `include-unresolved`:
    like Pug, validate now appends `.pug` before resolving it.
-   An extensionless `layout` (`layout: pages/default`) is now reported as
    `layout-unresolved`, with the missing `.pug` as the fix. The build passes
    the value to Pug as is and fails on it even when `pages/default.pug`
    exists; validate used to accept it.

## [1.4.1] - 2026-10-11

### Changed

-   README shows the Test workflow and npm version badges under the title, like every other Nera package.

## [1.4.0] - 2026-10-09

### Changed

-   **`engines.node` corrected from `>=20.0.0` to `^20.19.0 || >=22.0.0`**,
    matching `@nera-static/core` 4.14.0. Through core, validate pulls in
    `entities@8` (via markdown-it 15), which declares `>=20.19.0`, and
    `rimraf`/`glob` already excluded Node 21; the old range claimed support
    the dependency tree does not, and installing on an older Node 20 printed
    `EBADENGINE` warnings. This documents the real floor rather than removing
    working support; Node 20 itself reached end of life on 2026-04-30. If you
    are below 20.19, upgrade Node (22 LTS recommended).

## [1.3.0] - 2026-10-09

### Added

-   `ignore: { <rule-id>: [path, …] }` in `config/validate.yaml` silences a
    rule on the listed files and folders, in `validateSite` and
    `validateOutput` alike. Paths are relative to the site root, a folder
    covers everything below it, and `*` stands for one folder name
    (`pages/*/references`). Made for `layout-missing` on content fragments and
    drafts, which have no `layout` on purpose. Unusable values are reported as
    `config-invalid` and ignored.

### Changed

-   `validateSite` now reads `config/validate.yaml` (for `ignore`), so a file
    that does not parse is a `yaml-parse` error in `nera validate` too, not
    only in `nera check`. Without the file, results are unchanged.

## [1.2.0] - 2026-10-09

### Added

-   `validateOutput({ cwd, dir = 'public' })` — a second pass over the **built**
    HTML (slice 1 of `ROADMAP-compliance.md`). Throws a "run `nera build` first"
    error when the folder is missing or holds no HTML. Results share
    `validateSite`'s shape plus `source` (the page behind an output file); an
    identical finding on two or more files is collapsed into one, with every
    occurrence under `files`. `validateSite` is unchanged.
-   `config/validate.yaml`: `rules: { <id>: error|warning|off }` sets a rule's
    level; frontmatter `validate_ignore: [<id>, …]` silences rules per page.
    An unknown level is reported as `config-invalid`.
-   First output rule, `a11y-html-lang` (warning): `<html>` without a non-empty
    `lang` (WCAG 3.1.1).
-   The rest of the accessibility rules (slice 2), all hints in English with
    the WCAG criterion: `a11y-title` (2.4.2), `a11y-h1` (1.3.1),
    `a11y-heading-skip` (1.3.1), `a11y-img-alt` (1.1.1), `a11y-form-label`
    (1.3.1, 4.1.2), `a11y-link-name` (2.4.4, 4.1.2), `a11y-main` (1.3.1),
    `a11y-skip-link` (2.4.1), `a11y-nav-name` (1.3.1), `a11y-duplicate-id`
    (4.1.2) and `a11y-viewport-zoom` (1.4.4) as warnings; `a11y-link-lang`
    (3.1.2), `a11y-target-blank` (3.2.5) and `a11y-reduced-motion` (2.3.3)
    opt-in (`off` until enabled in `config/validate.yaml`).
-   `validateOutput` also reads the output's CSS files, for
    `a11y-reduced-motion` (plain text matching, no CSS parser). CSS findings
    carry no `source`, and `validate_ignore` does not apply to them.
-   Privacy and legal-notice rules (slice 3), hints in English with the law in
    brackets, never a verdict: `privacy-third-party` (resources loaded from
    another host, in HTML and CSS; specific messages for Google Fonts, YouTube,
    Vimeo, Google Analytics / Tag Manager and maps), `privacy-insecure`
    (`http://` resources and form actions), `legal-imprint-link` (§ 5 DDG),
    `legal-privacy-link` (Art. 13 DSGVO) and `legal-outdated-law` (TMG, TTDSG,
    § 55 RStV on the legal pages only) as warnings; `privacy-storage`
    (`document.cookie`, `localStorage`, `sessionStorage`, `indexedDB` in inline
    scripts and `.js` files, § 25 TDDDG) opt-in.
-   `config/validate.yaml` also takes `legal.imprint` / `legal.privacy` (per
    language, the site path every page must link to) and
    `privacy.allowed_hosts`. Unusable values are reported as `config-invalid`
    and ignored.
-   The site's own host is `origin` in `config/app.yaml`, else `app_origin` in
    `config/canonical-links.yaml` — the same resolution as
    `plugin-canonical-links`. Without either, only relative URLs count as the
    site's own.
-   `validateOutput` also reads the output's `.js` files, for `privacy-storage`.
-   Dependencies `htmlparser2` ^10.1.0 and `domutils` ^3.2.2 — the last majors
    that keep the Node >= 20 floor (11+ require >= 20.19).
-   `nera-validate --output` runs `validateOutput` over the built `public/`
    (the pass `nera check` runs; this bin has no verbs). Same exit code: 1
    only when a finding has the level `error`.
-   `formatOutputResults(results)`: `formatResults` ending with `OUTPUT_NOTE`,
    the reminder that a clean run is not proof of compliance (automated checks
    find only part of the WCAG problems) and that the hints are not legal
    advice. Used by the bin's `--output` and by `nera check`.
-   README: the output pass — rule tables with default levels and the WCAG
    criterion or law, `config/validate.yaml`, `validate_ignore`, the site's own
    host and the German/English link-text heuristic.

## [1.1.0] - 2026-10-08

### Added

-   `theme-shadowed` warning: a `nera new` starter template (marked with
    `//- nera:scaffold-default`) that hides the configured theme's file of the
    same name. Site views win over theme views file by file, so after
    installing a theme the starter layout kept the site looking unthemed with
    no hint why. Deliberate overrides — any same-named file without the marker
    — stay silent. `SCAFFOLD_MARKER` is exported.

## [1.0.0] - 2026-07-24

Initial release — Slice 3 of the core consolidation (`ROADMAP-core.md`) and the
Nera Pro platform's M1.2 prerequisite.

### Added

-   `validateSite({ cwd })` — validates a Nera site the way the build sees it and
    returns structured `{ file, line, severity, rule, message }` results. Pure and
    read-only. Resolves layouts and includes through the **canonical** layered
    resolver imported from `@nera-static/core` (`resolveSiteModel`, `resolveEntry`,
    `makeLayeredResolver`) — no forked copy, so the CLI and the platform agree on
    "valid."
-   Checks: `config/app.yaml` and page frontmatter parse (`yaml-parse`); a
    configured theme resolves (`theme-unresolved`); a page declares `layout`
    (`layout-missing`, a warning — the build skips such a page silently); the
    layout resolves in the theme-aware view chain (`layout-unresolved`); every
    `include`/`extends` in the reachable pug graph resolves (`include-unresolved`,
    reported once per template ref, cycle-safe). Pug's `.pug` auto-append is
    reproduced, so both extensioned and extensionless includes are judged as the
    build would.
-   `hasErrors(results)` — true if any result is an error (warnings do not fail).
-   `formatResults(results)` — grouped, colourised output shared by the bin and
    the `nera validate` subcommand.
-   `nera-validate` bin — validates the current directory and exits 1 on any
    error, so it is safe as a pre-publish or CI gate.
