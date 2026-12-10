import fssync from 'node:fs'
import path from 'node:path'
import YAML from 'yaml'
import { resolveSiteModel, resolveEntry } from '@nera-static/core'
import { themeSpec } from '@nera-static/core/theme'
import { PUBLISHED_KEYS, UPDATED_KEYS, toDate } from '@nera-static/plugin-utils/dates'
import { splitFrontmatter } from '@nera-static/plugin-utils/frontmatter'
import { walkFiles } from '@nera-static/plugin-utils/files'
import {
    FRONTMATTER_START_LINE, PAGE_YAML_OPTIONS, frontmatterKeyLine,
} from './src/frontmatter.js'
import { collectIncludeFindings } from './src/pug-refs.js'
import {
    OUTSIDE_ROOT_RULE, appKeyLine, checkFolder, createFileGate, createRootGuard,
    outsideRoot,
} from './src/root.js'
import {
    createPageDataContext,
    collectPageDataFindings,
} from './src/page-data.js'
import { formatResults, formatOutputResults, OUTPUT_NOTE } from './src/format.js'
import { validateOutput } from './src/output.js'
import {
    readPluginKey,
    readValidateYaml,
    readIgnore,
    isIgnored,
    yamlParseMessage,
} from './src/config.js'

export { formatResults, formatOutputResults, OUTPUT_NOTE, validateOutput }

const rel = (cwd, abs) => path.relative(cwd, abs).split(path.sep).join('/')

// plugin-one-page's frontmatter key (`property_name` in `config/one-page.yaml`)
// when the site does not set one.
const DEFAULT_ONE_PAGE_KEY = 'add_to_page'

// Any finding of severity 'error' makes the site invalid (a warning does not).
export const hasErrors = (results) =>
    results.some((r) => r.severity === 'error')

// The marker `nera new` puts on the first line of its starter templates
// (`layouts/layout.pug`, `pages/default.pug`). It lets the validator tell an
// untouched starter file apart from a deliberate child-theme override.
export const SCAFFOLD_MARKER = 'nera:scaffold-default'

// Site views win over theme views, file by file — that is the child-theme
// contract. So a `nera new` starter file left in place hides the theme's file
// of the same name, and the theme looks as if it does nothing. Flag only files
// that still carry the scaffold marker: any other same-named file is a
// deliberate override and must stay silent.
function collectShadowFindings(model, cwd, guard, findings) {
    if (!model.theme) return
    const siteViews = model.roots[0]
    const walk = walkFiles(siteViews, { ext: '.pug', dotfiles: true, within: guard.root })
    for (const abs of walk) {
        const relPath = path.relative(siteViews, abs)
        if (!guard.exists(path.join(model.theme.viewsRoot, relPath))) {
            continue
        }
        const lines = fssync.readFileSync(abs, 'utf-8').split('\n')
        const markerIndex = lines.findIndex((l) => l.includes(SCAFFOLD_MARKER))
        if (markerIndex === -1) continue
        const name = relPath.split(path.sep).join('/')
        findings.push({
            file: rel(cwd, abs),
            line: markerIndex + 1,
            severity: 'warning',
            rule: 'theme-shadowed',
            message:
                `the \`nera new\` starter file hides the theme's own ${name} — ` +
                'delete it to use the theme\'s, or remove the ' +
                `\`${SCAFFOLD_MARKER}\` line to keep it on purpose`,
        })
    }
}

// Resolve a page's `layout` to an existing file through the layered chain.
// Null if unresolved. Unlike an include, an extensionless layout gets no `.pug`:
// the build hands resolveEntry's path straight to `pug.compileFile`, which
// fails on `pages/default` even when `pages/default.pug` exists. The caller
// has checked every path it probes against the root guard.
function resolveLayout(layout, roots) {
    const entry = resolveEntry(layout, roots)
    return fssync.existsSync(entry) ? entry : null
}

// `layout-unresolved`: the files resolveLayout looked for, site-relative — the
// value under each view root (site views, then theme views) — and the fix: the
// missing `.pug` extension for an extensionless value, else the site's copy to
// create.
function layoutUnresolvedMessage(layout, roots, cwd, guard) {
    // A Set: a theme whose views are the site's own would list a path twice.
    const looked = [...new Set(roots.map((root) => path.join(root, layout)))]
    const shown = looked.map((abs) => rel(cwd, abs))
    const what = `layout "${layout}" not found in views${
        roots.length > 1 ? ' or theme' : ''
    } — looked for ${shown.join(', ')}`
    if (!path.extname(layout)) {
        const exists = looked.some((abs) => guard.exists(`${abs}.pug`))
        return `${what}; add the extension, \`layout: ${layout}.pug\`, since ` +
            'the build does not append `.pug` to a layout' +
            (exists ? '' : `, and create ${shown[0]}.pug`)
    }
    const create = shown.length > 1 ? shown[0] : 'it'
    return `${what}; create ${create}, or fix \`layout\` to name an existing ` +
        'template'
}

// Where a site's templates live, for messages: `theme/views`, plus the theme's
// views folder when a theme is configured.
const viewsText = (roots, cwd) =>
    roots.map((root) => rel(cwd, root)).join(' or ')

// `path-outside-root` for a `layout` that leaves the site.
const layoutOutsideMessage = (layout, roots, cwd) =>
    `\`layout: ${layout}\` leads outside the site — the validator does not ` +
    'open it and the build would read a file the site does not hold; name a ' +
    `template inside ${viewsText(roots, cwd)}`

// Core's code for a local theme outside the `root` option (core 4.22.0).
const ERR_OUTSIDE_ROOT = 'ERR_NERA_OUTSIDE_ROOT'

// The theme error: `theme-unresolved`, or `path-outside-root` for a local
// theme outside the root, at the `theme:` line of config/app.yaml — null when
// the theme comes from NERA_THEME. Core's text already reads `<what> — <what
// to do>` (core 4.18.1) and quotes the spec as written (core 4.22.0).
function themeFinding(model, appYaml, lineOf) {
    const outside = model.themeErrorCode === ERR_OUTSIDE_ROOT
    return {
        file: appYaml,
        line: outside && !themeSpec({}, process.env) ? lineOf(['theme']) : null,
        severity: 'error',
        rule: outside ? OUTSIDE_ROOT_RULE : 'theme-unresolved',
        message: model.themeError,
    }
}

// Links under the pages folder that lead out of the site: `walkFiles({
// within })` skips them silently, so each is reported here, at the link. Only
// the folder's own tree is listed: a link is never entered (Node's recursive
// `readdirSync` would enter a linked folder), and the gate decides by the
// link's real path, so nothing outside is listed or stat'ed. Dot entries are
// left out, as core leaves them out of the build. A pages folder that does
// not exist (or is no folder) has no links.
function collectPageLinkFindings(folder, gate) {
    let entries
    try {
        entries = fssync.readdirSync(folder, { withFileTypes: true })
    } catch {
        return
    }
    for (const entry of entries) {
        if (entry.name.startsWith('.')) continue
        const abs = path.join(folder, entry.name)
        if (entry.isSymbolicLink()) gate(abs)
        else if (entry.isDirectory()) collectPageLinkFindings(abs, gate)
    }
}

// The layout most pages use (the first one seen on a tie), as the example in
// `layout-missing`. Null when no page has a layout that resolves.
function mostUsed(counts) {
    let best = null
    for (const [layout, n] of counts) {
        if (best === null || n > counts.get(best)) best = layout
    }
    return best
}

// The frontmatter keys a page's date is read from: `createdAt` (core, else
// the file date) and the published and updated keys of plugin-utils' `/dates`,
// which sitemap, feed and structured-data read.
const DATE_KEYS = ['createdAt', ...PUBLISHED_KEYS, ...UPDATED_KEYS]

// `date-invalid`: a date key whose value plugin-utils' `toDate` cannot read,
// the parser the plugins use. Core passes `createdAt` on anyway, so a page
// list orders and prints the page by a bogus date, and the plugins drop the
// value. `meta` is parsed without the timestamp tag, so an unquoted date is
// still the text the author wrote; that also catches `2026-13-45` and
// `2026-02-30`, which the tag would roll over into a real date. An empty
// value is no finding: core falls back to the file date, as for a missing key.
function collectDateFindings(meta, raw, file, findings) {
    for (const key of DATE_KEYS) {
        const value = meta[key]
        if (value === undefined || value === null || value === '') continue
        if (toDate(value)) continue
        findings.push({
            file,
            line: frontmatterKeyLine(raw, key),
            severity: 'warning',
            rule: 'date-invalid',
            message: `\`${key}\` ${JSON.stringify(value)} is not a date — ` +
                'pages ordered or printed by date get it wrong; write it as ' +
                `\`YYYY-MM-DD\`, e.g. \`${key}: 2026-10-25\``,
        })
    }
}

/**
 * Validate a Nera site the way the build will see it. Pure and read-only — it
 * renders nothing and writes nothing. The Nera CLI (`nera validate`) and the
 * Nera Pro platform both call this, so "valid" means the same thing everywhere.
 *
 * Checks:
 *   - config/app.yaml parses (yaml-parse)
 *   - the configured theme resolves (theme-unresolved)
 *   - each page's frontmatter parses (yaml-parse)
 *   - a `createdAt` or published/updated date value reads as a date
 *     (date-invalid — a warning: the page would be ordered and printed by a
 *     bogus date, and the plugins drop it)
 *   - a page's `page_data` (@nera-static/plugin-page-data) is a name or a list
 *     of names (page-data-type), each naming a data file inside the data folder
 *     (page-data-missing) that parses (page-data-invalid, at the data file);
 *     on a site with two or more languages, every language map in such a file
 *     carries each site language (page-data-language — a warning: the plugin
 *     falls back to `app.lang`)
 *   - each page declares `layout` (layout-missing — a warning: the build would
 *     silently skip the page; `type: stack` pages of @nera-static/plugin-stacks
 *     and @nera-static/plugin-one-page sections — pages whose one-page key
 *     (`property_name` in config/one-page.yaml, default `add_to_page`) is set —
 *     are exempt, they have no layout on purpose)
 *   - the layout resolves through the theme-aware view chain (layout-unresolved)
 *   - every include/extends in the reachable pug graph resolves (include-unresolved)
 *   - no `nera new` starter template hides a theme file of the same name
 *     (theme-shadowed — a warning: the build uses the starter, not the theme)
 *   - nothing leads outside `root` (path-outside-root): a `layout`, an
 *     include/extends target, a local theme (`theme:` or NERA_THEME), the
 *     config, views, pages or data folder, and — through a symbolic link — a
 *     page, a data file or a config file (app.yaml, validate.yaml,
 *     one-page.yaml, page-data.yaml), links followed. Such a path is
 *     reported, never probed or read, and an outside folder is skipped. A
 *     theme package is trusted as a second root.
 *
 * `ignore: { <rule-id>: [path, …] }` in config/validate.yaml silences a rule
 * on the listed files and folders — e.g. `layout-missing` on content fragments
 * another page includes, or on drafts. It cannot silence `path-outside-root`.
 *
 * @param {object} [options]
 * @param {string} [options.cwd=process.cwd()] the site
 * @param {string} [options.root=cwd] the folder nothing may be read outside
 *     of — a hosted run passes its checkout
 * @returns {Array<{file:string, line:number|null, severity:'error'|'warning',
 *                  rule:string, message:string}>}
 */
export function validateSite({ cwd = process.cwd(), root = cwd } = {}) {
    const findings = []
    const siteRoot = path.resolve(cwd, root)
    const model = resolveSiteModel({ cwd, root: siteRoot })
    const guard = createRootGuard({ cwd, root: siteRoot, model })
    const gate = createFileGate({ guard, cwd }, findings)

    // app.yaml lives under the config folder (which only comes from settings).
    const appYaml = `${model.folders.config.replace(/^\.\//, '')}/app.yaml`

    // A config folder outside the site is reported once; its files then stay
    // unread without a finding each. A symlinked file in it is reported at
    // the link (core did not read an app.yaml outside).
    const configInside = checkFolder({
        guard, cwd, model, key: 'config', abs: path.resolve(cwd, model.folders.config),
    }, findings)
    const configGate = configInside ? gate : () => false
    if (model.appConfigOutsideRoot) configGate(path.resolve(cwd, appYaml))

    if (model.appConfigError) {
        findings.push({
            file: appYaml,
            line: model.appConfigErrorLine ?? null,
            severity: 'error',
            rule: 'yaml-parse',
            message: yamlParseMessage(
                'config could not be parsed', model.appConfigError,
            ),
        })
    }

    if (model.themeError) {
        findings.push(themeFinding(model, appYaml,
            (steps) => appKeyLine({ guard, cwd, model }, steps)))
    }

    // A configured folder, or a default one that is a link, may lead out of
    // the site: reported once, then skipped (the page loop leaves out layout
    // and include checks without the views folder). Core leaves a local theme
    // outside the site out of the chain (reported above), and a package
    // theme is the guard's second root, so every root in it is inside.
    const viewsInside = checkFolder(
        { guard, cwd, model, key: 'views', abs: model.roots[0] }, findings,
    )
    const roots = model.roots
    if (viewsInside) collectShadowFindings(model, cwd, guard, findings)

    const configFindings = []
    const { config, file } = readValidateYaml(
        cwd, model.folders.config, configFindings, configGate,
    )

    const pagesDir = path.resolve(cwd, model.folders.pages)
    const visitedPug = new Set()
    // Layout values of the pages whose layout resolves, with their page count,
    // and the pages without one: their message names the most-used layout as
    // the example, so it is written once every page has been read.
    const layoutCounts = new Map()
    const noLayout = []
    const pageData = createPageDataContext(model, cwd, { gate, configGate })
    pageData.skip = !checkFolder(
        { guard, cwd, model, key: 'data', abs: pageData.dataFolder }, findings,
    )
    const pagesInside = checkFolder(
        { guard, cwd, model, key: 'pages', abs: pagesDir }, findings,
    )
    const onePageKey = readPluginKey(cwd, model.folders.config, 'one-page',
        'property_name', DEFAULT_ONE_PAGE_KEY, configGate)
    if (pagesInside) collectPageLinkFindings(pagesDir, gate)

    // Pages are listed as core lists them: dot files and dot folders such as
    // `pages/.drafts/` are skipped, because the build never renders them.
    const pages = pagesInside ? walkFiles(pagesDir, { ext: '.md', within: guard.root }) : []
    for (const abs of pages) {
        const raw = fssync.readFileSync(abs, 'utf-8')
        const fm = splitFrontmatter(raw)

        let meta = {}
        if (fm) {
            try {
                meta = YAML.parse(fm.yamlText, PAGE_YAML_OPTIONS) || {}
            } catch (err) {
                const errLine = err.linePos?.[0]?.line ?? 1
                findings.push({
                    file: rel(cwd, abs),
                    line: FRONTMATTER_START_LINE + errLine - 1,
                    severity: 'error',
                    rule: 'yaml-parse',
                    message: yamlParseMessage(
                        'frontmatter YAML', err.message, FRONTMATTER_START_LINE - 1,
                    ),
                })
                continue
            }
        }

        collectDateFindings(meta, raw, rel(cwd, abs), findings)
        collectPageDataFindings(meta, raw, rel(cwd, abs), pageData, findings)

        if (!meta.layout) {
            // A plugin-stacks fragment is layout-less on purpose: the plugin
            // exposes it as `app.stacks` for other pages to embed.
            if (meta.type === 'stack') continue
            // A plugin-one-page section is merged into the page its key names
            // — the plugin's own filter: any truthy value.
            if (meta[onePageKey]) continue
            const finding = {
                file: rel(cwd, abs),
                // The opening `---`: the key is missing, so the fence is the
                // closest line that belongs to the frontmatter.
                line: fm ? 1 : null,
                severity: 'warning',
                rule: 'layout-missing',
                message: '',
            }
            findings.push(finding)
            noLayout.push(finding)
            continue
        }

        // Without the views folder there is nothing to resolve against.
        if (!viewsInside) continue

        const value = String(meta.layout)
        // Every path resolveEntry probes: the value below each view root.
        if (!roots.every((r) => guard.inside(path.join(r, value)))) {
            findings.push(outsideRoot(rel(cwd, abs),
                frontmatterKeyLine(raw, 'layout'),
                layoutOutsideMessage(value, roots, cwd)))
            continue
        }

        const entry = resolveLayout(meta.layout, roots)
        if (!entry) {
            findings.push({
                file: rel(cwd, abs),
                line: frontmatterKeyLine(raw, 'layout'),
                severity: 'error',
                rule: 'layout-unresolved',
                message: layoutUnresolvedMessage(value, roots, cwd, guard),
            })
            continue
        }

        layoutCounts.set(value, (layoutCounts.get(value) ?? 0) + 1)

        collectIncludeFindings(entry, roots, cwd, guard, visitedPug, findings)
    }

    const example = mostUsed(layoutCounts)
    for (const finding of noLayout) {
        finding.message =
            'page has no `layout` — the build skips it silently; add ' +
            (example ? `\`layout: ${example}\`` : 'a `layout:` key') +
            ` to its frontmatter (a template in ${viewsText(roots, cwd)}), ` +
            'or, if it has none on purpose (a fragment or draft), add ' +
            `\`ignore: { layout-missing: [${finding.file}] }\` to ${file}`
    }

    const ignore = readIgnore(config, file, configFindings)
    return [
        ...configFindings,
        // `ignore:` never silences path-outside-root (src/root.js).
        ...findings.filter((f) => f.rule === OUTSIDE_ROOT_RULE || !isIgnored(f, ignore)),
    ]
}
