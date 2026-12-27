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
import { CMS_FIELD_TYPES, CMS_FILE, readCmsDeclaration } from './src/cms.js'
import { collectIncludeFindings } from './src/pug-refs.js'
import {
    OUTSIDE_ROOT_RULE, appKeyLine, checkFolder, createFileGate, gateCoreConfig,
    createRootGuard, outsideRoot, yamlKeyLines,
} from './src/root.js'
import {
    createPageDataContext,
    collectPageDataFindings,
} from './src/page-data.js'
import {
    formatResults, formatOutputResults, formatExternalResults, OUTPUT_NOTE,
} from './src/format.js'
import { validateOutput } from './src/output.js'
import { checkExternalLinks } from './src/external-links.js'
import {
    readPluginKey,
    readValidateYaml,
    readIgnore,
    isIgnored,
    yamlParseMessage,
} from './src/config.js'

export {
    formatResults, formatOutputResults, formatExternalResults, OUTPUT_NOTE,
    validateOutput, checkExternalLinks,
    readCmsDeclaration, CMS_FIELD_TYPES,
}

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

// Core's code for a theme outside the `root` option: a local one (core 4.22.0)
// or, with `trustPackageTheme: false`, a package (core 4.24.0).
const ERR_OUTSIDE_ROOT = 'ERR_NERA_OUTSIDE_ROOT'

// The theme error: `theme-unresolved`, or `path-outside-root` for a theme
// outside the root, at the `theme:` line of config/app.yaml — null when the
// theme comes from NERA_THEME. Core's text already reads `<what> — <what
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

// The date keys under which a boolean is a finding too: core copies a `true`
// under `date` into `createdAt`, where plugin-utils' `orderDate` warns about
// it, and a `false` silently gives the page the file date.
const NO_FLAG_KEYS = ['createdAt', 'date']

// `date-invalid`: a date key whose value plugin-utils' `toDate` cannot read,
// the parser the plugins use. Core passes `createdAt` on anyway, so a page
// list orders and prints the page by a bogus date, and the plugins drop the
// value. `meta` is parsed without the timestamp tag, so an unquoted date is
// still the text the author wrote; that also catches `2026-13-45` and
// `2026-02-30`, which the tag would roll over into a real date. An empty
// value is no finding: core falls back to the file date, as for a missing key.
// Nor is a boolean, except under `NO_FLAG_KEYS`: `published: false` is a draft
// flag, not a mistyped date, and plugin-utils' `pageDate` skips it as well.
function collectDateFindings(meta, raw, file, findings) {
    for (const key of DATE_KEYS) {
        const value = meta[key]
        if (value === undefined || value === null || value === '') continue
        if (typeof value === 'boolean' && !NO_FLAG_KEYS.includes(key)) continue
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

// The page that documents config/cms.yaml, which the `cms-yaml-*` messages name.
const CMS_DOCS = 'https://nera.js.org/docs/cms-yaml.html'

// Prefix of a page type key that names a folder of pages without a `layout`.
const CMS_FOLDER_KEY = 'folder:'

// `cms-yaml-layout-missing`: a page type key is the `layout` of its pages, so
// one that names no template file is a typo, which the reader cannot see. No
// path outside the site or its theme is probed. An unresolved theme could hold
// the template and has its own finding, so nothing is reported then.
function collectCmsLayoutFindings(pageTypes, { cwd, model, guard }, findings) {
    if (model.themeError) return
    const { roots } = model
    const isTemplate = (abs) => guard.exists(abs) && fssync.statSync(abs).isFile()
    // Parsed at the first finding, then once for all of them.
    let lineOf = null

    for (const { page_type: key } of pageTypes) {
        if (key.startsWith(CMS_FOLDER_KEY)) continue
        if (roots.some((root) => isTemplate(path.join(root, key)))) continue
        const withExtension = roots.some((root) => isTemplate(path.join(root, `${key}.pug`)))
        const fix = withExtension
            ? `add the extension, \`${key}.pug\`, as in the \`layout\` of its pages`
            : 'write it exactly as the `layout` of its pages, or as ' +
                `\`${CMS_FOLDER_KEY}pages/<folder>\` for pages without one`
        lineOf ??= yamlKeyLines(path.resolve(cwd, CMS_FILE))
        findings.push({
            file: CMS_FILE,
            line: lineOf(['page_types', key]),
            severity: 'warning',
            rule: 'cms-yaml-layout-missing',
            message: `page type ${JSON.stringify(key)} names no template in ${viewsText(roots, cwd)} — ${fix}`,
        })
    }
}

// config/cms.yaml, the editing schema of Nera Pro. The build ignores the file,
// so everything here is a warning: `cms-yaml-unreadable` when the file is
// ignored whole, `cms-yaml-ignored` for each key or value in it that is, both
// in the words of the reader Nera Pro uses. A config folder that leads outside
// the site is not entered.
function collectCmsFindings({ cwd, model, guard, viewsInside }, findings) {
    if (!guard.inside(path.dirname(path.resolve(cwd, CMS_FILE)))) return
    const declaration = readCmsDeclaration(cwd)
    if (!declaration) return

    const unreadable = declaration.page_types === null
    const fix = unreadable
        ? 'use a regular file with valid YAML and `page_types:` at the top level'
        : 'fix or remove it'
    for (const { line, message } of declaration.warnings) {
        findings.push({
            file: CMS_FILE,
            line,
            severity: 'warning',
            rule: unreadable ? 'cms-yaml-unreadable' : 'cms-yaml-ignored',
            message: `${message} — ${fix}, see ${CMS_DOCS}`,
        })
    }
    if (viewsInside) collectCmsLayoutFindings(declaration.page_types ?? [], { cwd, model, guard }, findings)
}

/**
 * Validate a Nera site the way the build will see it. Pure and read-only — it
 * renders nothing and writes nothing. The Nera CLI (`nera validate`) and the
 * Nera Pro platform both call this, so "valid" means the same thing everywhere.
 *
 * Checks:
 *   - config/app.yaml parses (yaml-parse)
 *   - the configured theme resolves (theme-unresolved)
 *   - each `folders.<key>` in config/app.yaml is a string (folder-type, at
 *     its line — the build fails with ERR_NERA_FOLDER_INVALID)
 *   - each page's frontmatter parses (yaml-parse)
 *   - a `createdAt` or published/updated date value reads as a date
 *     (date-invalid — a warning: the page would be ordered and printed by a
 *     bogus date, and the plugins drop it); a boolean such as the draft flag
 *     `published: false` is skipped, except under `createdAt` and `date`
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
 *   - config/cms.yaml, the editing schema only Nera Pro reads, is a readable
 *     YAML mapping (cms-yaml-unreadable), holds no key or value Nera Pro
 *     ignores (cms-yaml-ignored), and each page type key names a template or
 *     a `folder:` (cms-yaml-layout-missing) — all warnings: the build does not
 *     read the file. Its place is fixed, whatever `folders.config` says.
 *   - nothing leads outside `root` (path-outside-root): a `layout`, an
 *     include/extends target, a local theme (`theme:` or NERA_THEME), the
 *     config, views, pages or data folder, and — through a symbolic link — a
 *     page, a data file or a config file (app.yaml, validate.yaml,
 *     one-page.yaml, page-data.yaml), links followed. Such a path is
 *     reported, never probed or read, and an outside folder is skipped. A
 *     theme package is trusted as a second root, unless `trustPackageTheme` is
 *     false: then a package theme that is not found inside `root` is reported
 *     too, without a lookup outside.
 *
 * `ignore: { <rule-id>: [path, …] }` in config/validate.yaml silences a rule
 * on the listed files and folders — e.g. `layout-missing` on content fragments
 * another page includes, or on drafts. It cannot silence `path-outside-root`.
 *
 * @param {object} [options]
 * @param {string} [options.cwd=process.cwd()] the site
 * @param {string} [options.root=cwd] the folder nothing may be read outside
 *     of — a hosted run passes its checkout
 * @param {boolean} [options.trustPackageTheme=true] whether a theme installed
 *     as a package may live outside `root` (`npm link`, a hoisted theme); a
 *     hosted run passes false
 * @returns {Array<{file:string, line:number|null, severity:'error'|'warning',
 *                  rule:string, message:string}>}
 */
export function validateSite({
    cwd = process.cwd(), root = cwd, trustPackageTheme = true,
} = {}) {
    const findings = []
    const siteRoot = path.resolve(cwd, root)
    const model = resolveSiteModel({ cwd, root: siteRoot, trustPackageTheme })
    const guard = createRootGuard({ cwd, root: siteRoot, model, trustPackageTheme })
    const gate = createFileGate({ guard, cwd }, findings)

    // app.yaml lives under the config folder (which only comes from settings).
    const appYaml = `${model.folders.config.replace(/^\.\//, '')}/app.yaml`

    // A config folder outside the site is reported once; its files then stay
    // unread without a finding each. A symlinked file in it is reported at
    // the link (core did not read an app.yaml or theme.yaml outside).
    const configInside = checkFolder({
        guard, cwd, model, key: 'config', abs: path.resolve(cwd, model.folders.config),
    }, findings)
    const configGate = configInside ? gate : () => false
    gateCoreConfig({ cwd, model }, configGate)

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

    // A folders.<key> that is no string: core used the default folder and
    // names the value; the build fails on it with the same message.
    for (const { key, message } of model.folderErrors) {
        findings.push({
            file: appYaml,
            line: appKeyLine({ guard, cwd, model }, ['folders', key]),
            severity: 'error',
            rule: 'folder-type',
            message,
        })
    }

    // A configured folder, or a default one that is a link, may lead out of
    // the site: reported once, then skipped (the page loop leaves out layout
    // and include checks without the views folder). Core leaves a local theme
    // outside the site out of the chain (reported above), and so it does an
    // untrusted package theme; a trusted one is the guard's second root. So
    // every root in the chain is inside.
    const viewsInside = checkFolder(
        { guard, cwd, model, key: 'views', abs: model.roots[0] }, findings,
    )
    const roots = model.roots
    if (viewsInside) collectShadowFindings(model, cwd, guard, findings)
    collectCmsFindings({ cwd, model, guard, viewsInside }, findings)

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
    // Pages are listed as core lists them: dot files and dot folders such as
    // `pages/.drafts/` are skipped, because the build never renders them.
    // Every link out below the folder, a page or not, is reported at the link
    // and left unread (`onSkip`).
    const pages = pagesInside
        ? walkFiles(pagesDir, { ext: '.md', within: guard.root, onSkip: gate })
        : []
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
