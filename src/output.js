import fssync from 'node:fs'
import path from 'node:path'
import YAML from 'yaml'
import { resolveSiteModel } from '@nera-static/core'
import { splitFrontmatter } from '@nera-static/plugin-utils/frontmatter'
import { walkFiles } from '@nera-static/plugin-utils/files'
import { normalizeBasePath, resolveOrigin } from '@nera-static/plugin-utils/urls'
import { isPlainObject } from '@nera-static/plugin-utils/values'
import { PAGE_YAML_OPTIONS } from './frontmatter.js'
import { parseHtml } from './html.js'
import { LINK_EXTERNAL_RULE, createLinkIndex, decode } from './links.js'
import { OUTPUT_RULES, findLegalPages } from './output-rules.js'
import {
    invalid,
    readValidateYaml,
    readIgnore,
    isIgnored,
} from './config.js'
import {
    checkFolder, createFileGate, createRootGuard, gateCoreConfig, outsideRoot,
} from './root.js'

const rel = (cwd, abs) => path.relative(cwd, abs).split(path.sep).join('/')

const LEVELS = ['error', 'warning', 'off']

// How many example files a collapsed finding names in its message.
const COLLAPSE_EXAMPLES = 3

// The example path for each `legal.<kind>` in config-invalid messages.
const LEGAL_EXAMPLE = { imprint: '/de/impressum.html', privacy: '/de/datenschutz.html' }

// `legal.imprint` / `legal.privacy`: per language, the site path every page of
// that language must link to. Keys are lower-cased to match `<html lang>`.
function readLegalPaths(config, kind, file, findings) {
    const value = config.legal?.[kind]
    if (value == null) return {}
    if (!isPlainObject(value)) {
        findings.push(invalid(file,
            `legal.${kind} must map languages to paths — write it as ` +
            `\`${kind}: { de: ${LEGAL_EXAMPLE[kind]} }\`; ignoring it`))
        return {}
    }
    const paths = {}
    for (const [lang, sitePath] of Object.entries(value)) {
        if (typeof sitePath !== 'string' || !sitePath.startsWith('/')) {
            findings.push(invalid(file,
                `legal.${kind}.${lang} is "${sitePath}" — use a site path ` +
                `starting with \`/\`, such as ${LEGAL_EXAMPLE[kind]}; ignoring it`))
            continue
        }
        paths[lang.toLowerCase()] = sitePath
    }
    return paths
}

// `privacy.allowed_hosts`: host names the owner has accounted for, which
// privacy-third-party skips.
function readAllowedHosts(config, file, findings) {
    const value = config.privacy?.allowed_hosts
    if (value == null) return []
    if (!Array.isArray(value)) {
        findings.push(invalid(file,
            'privacy.allowed_hosts must be a list of host names — write ' +
            'it as `allowed_hosts: [cdn.example.org]`; ignoring it'))
        return []
    }
    return value.filter((host) => {
        if (typeof host === 'string' && /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(host)) {
            return true
        }
        findings.push(invalid(file,
            `privacy.allowed_hosts has "${host}" — use a bare host name, ` +
            'such as cdn.example.org; ignoring it'))
        return false
    }).map((host) => host.toLowerCase())
}

// `links.allowed_paths`: site paths the host adds after the build, such as a
// redirect or a copied-in demo. Each covers itself and everything below it.
// Returned in the spelling of a resolved link: decoded, NFC, no trailing slash.
function readAllowedPaths(config, file, findings) {
    const value = config.links?.allowed_paths
    if (value == null) return []
    if (!Array.isArray(value)) {
        findings.push(invalid(file,
            'links.allowed_paths must be a list of site paths — write it as ' +
            '`allowed_paths: [/themes/demo]`; ignoring it'))
        return []
    }
    return value.filter((p) => {
        if (typeof p === 'string' && /^\/(?!\/)[^?#*]*$/.test(p) && !p.split('/').includes('..')) {
            return true
        }
        findings.push(invalid(file,
            `links.allowed_paths has "${p}" — use a site path starting with ` +
            '`/`, such as /themes/demo, without `*`, `..`, `?` or `#` (it ' +
            'covers everything below it); ignoring it'))
        return false
    }).map((p) => decode(p).normalize('NFC').replace(/\/+$/, ''))
}

// Read config/validate.yaml: rule levels over the rule defaults, the legal pages,
// the allowed third-party hosts, the paths the host adds and the per-rule
// ignored paths. A missing file means the defaults. A broken file or an unusable
// value is reported as a finding and otherwise ignored. `gate` (src/root.js
// `createFileGate`) decides whether the file may be opened.
function loadConfig(cwd, configFolder, findings, gate) {
    const levels = {
        ...Object.fromEntries(OUTPUT_RULES.map((r) => [r.id, r.level])),
        [LINK_EXTERNAL_RULE]: 'warning', // checkExternalLinks' only rule
    }
    const { config, file } = readValidateYaml(cwd, configFolder, findings, gate)

    for (const [id, level] of Object.entries(config.rules || {})) {
        if (!(id in levels)) continue // a rule from a later release, or a typo
        if (!LEVELS.includes(level)) {
            findings.push(invalid(file,
                `rule "${id}" has level "${level}" — use ` +
                `${LEVELS.join(', ')}; keeping "${levels[id]}"`))
            continue
        }
        levels[id] = level
    }

    if (config.legal != null && !isPlainObject(config.legal)) {
        findings.push(invalid(file,
            'legal must be a mapping with `imprint` and `privacy` — put ' +
            '`imprint:` and `privacy:` under it, each mapping languages to ' +
            'paths; ignoring it'))
        config.legal = {}
    }
    if (config.privacy != null && !isPlainObject(config.privacy)) {
        findings.push(invalid(file,
            'privacy must be a mapping with `allowed_hosts` — put ' +
            '`allowed_hosts:` under it, a list of host names; ignoring it'))
        config.privacy = {}
    }
    if (config.links != null && !isPlainObject(config.links)) {
        findings.push(invalid(file,
            'links must be a mapping with `allowed_paths` — put ' +
            '`allowed_paths:` under it, a list of site paths; ignoring it'))
        config.links = {}
    }

    return {
        levels,
        legal: {
            imprint: readLegalPaths(config, 'imprint', file, findings),
            privacy: readLegalPaths(config, 'privacy', file, findings),
        },
        allowedHosts: readAllowedHosts(config, file, findings),
        allowedPaths: readAllowedPaths(config, file, findings),
        ignore: readIgnore(config, file, findings),
    }
}

// The site's own origin as a URL, resolved with plugin-utils' `resolveOrigin`,
// the way plugin-canonical-links does: `origin` in config/app.yaml, else
// `app_origin` in config/canonical-links.yaml. Null when neither is set or the
// file does not parse — then only relative URLs count as the site's own.
// canonical-links.yaml is read only when `origin` is blank, and only when
// `gate` lets it be opened.
function ownOrigin(cwd, model, gate) {
    const appOrigin = model.appConfig.origin
    const blank = typeof appOrigin !== 'string' || !appOrigin.trim().replace(/\/+$/, '')
    const canonical = path.resolve(cwd, model.folders.config, 'canonical-links.yaml')
    if (blank && !gate(canonical)) return null
    let origin
    try {
        origin = resolveOrigin({
            cwd,
            app: { origin: appOrigin, folders: { config: model.folders.config } },
        })
    } catch {
        return null // a broken canonical-links.yaml is the plugin's to report
    }
    try {
        const url = new URL(origin)
        return url.hostname ? url : null
    } catch {
        return null
    }
}

// The source page of an output file — the inverse of core's `meta.href`
// derivation (`pages/de/x.md` → `public/de/x.html`). Null for output with no
// page behind it, such as plugin-generated tag pages, and for a page that
// leads outside the root (reported at its link, never probed).
function sourcePage(outRel, pagesDir, guard) {
    const abs = path.join(pagesDir, outRel.replace(/\.html$/, '.md'))
    return guard.exists(abs) ? abs : null
}

// The rule ids a page silences via `validate_ignore` in its frontmatter (a list
// or a single id). Unparsable frontmatter is validateSite's to report.
function ignoredRules(sourceAbs) {
    const fm = splitFrontmatter(fssync.readFileSync(sourceAbs, 'utf-8'))
    if (!fm) return []
    try {
        const ignore = (YAML.parse(fm.yamlText, PAGE_YAML_OPTIONS) || {}).validate_ignore
        return [].concat(ignore ?? []).map(String)
    } catch {
        return []
    }
}

// A problem in a layout repeats on every page that uses it. Report identical
// findings (same rule, severity and message) on two or more files once,
// anchored at the first, with every occurrence under `files`. Repeats within a
// single file stay separate: they are distinct spots on one page. A
// `link-external` finding keeps its `url` and `status`, which are the same in
// the whole group because its message names both.
export function collapse(findings) {
    const groups = new Map()
    for (const f of findings) {
        const key = `${f.rule}\0${f.severity}\0${f.message}`
        if (!groups.has(key)) groups.set(key, [])
        groups.get(key).push(f)
    }

    return [...groups.values()].flatMap((group) => {
        const files = [...new Set(group.map((f) => f.file))]
        if (files.length < 2) return group
        const [first] = group
        const examples = files.slice(0, COLLAPSE_EXAMPLES)
        const more = files.length > COLLAPSE_EXAMPLES ? ', …' : ''
        return {
            file: first.file,
            line: first.line,
            severity: first.severity,
            rule: first.rule,
            message:
                `${first.message} (on ${files.length} pages, e.g. ` +
                `${examples.join(', ')}${more})`,
            files: group.map(({ file, line, source }) =>
                source ? { file, line, source } : { file, line },
            ),
            ...(first.url && { url: first.url, status: first.status }),
        }
    })
}

/**
 * Read the built output for a check over its pages: `validateOutput` and
 * `checkExternalLinks` (src/external-links.js) take the same options and see
 * the same pages, configuration and root guard through it. Throws when there is
 * no HTML to read. Without `pages`, `rootFindings` is all there is to say: the
 * output folder leads outside the root, or every page in it does.
 *
 * @param {object} options as `validateOutput`'s
 */
export function readOutput({
    cwd = process.cwd(), dir = 'public', root = cwd, trustPackageTheme = true,
} = {}) {
    const siteRoot = path.resolve(cwd, root)
    const model = resolveSiteModel({ cwd, root: siteRoot, trustPackageTheme })
    const guard = createRootGuard({ cwd, root: siteRoot, model, trustPackageTheme })
    const outDir = path.resolve(cwd, dir)

    // An output folder outside the root is the whole report: nothing in it is
    // listed, and there is no "build first" error, which would tell whether
    // it holds HTML.
    if (!guard.inside(outDir)) {
        return { rootFindings: [outsideRoot(rel(cwd, outDir) || '.', null,
            `the output folder \`${dir}\` leads outside the site — the ` +
            'validator does not read it; build into a folder inside the ' +
            'site and check that one')], pages: [] }
    }

    // Path findings come first and are never ignored. The output folder is
    // listed once: every link out in it is reported at the link (`onSkip`),
    // whatever its extension.
    const rootFindings = []
    const gate = createFileGate({ guard, cwd }, rootFindings)
    const skipped = []
    const onSkip = (abs) => {
        skipped.push(abs)
        gate(abs)
    }
    const outFiles = walkFiles(outDir, { dotfiles: true, within: guard.root, onSkip }).sort()
    const htmlFiles = outFiles.filter((abs) => path.extname(abs) === '.html')
    if (htmlFiles.length === 0) {
        if (rootFindings.length) return { rootFindings, pages: [] }
        throw new Error(
            `no built HTML in ${rel(cwd, outDir) || '.'}/ — run \`nera build\` first`,
        )
    }

    // A config folder outside is reported once and its files stay unread, as
    // in validateSite; so is a pages folder, whose output then has no source.
    const configInside = checkFolder({
        guard, cwd, model, key: 'config', abs: path.resolve(cwd, model.folders.config),
    }, rootFindings)
    const configGate = configInside ? gate : () => false
    // Core did not read an app.yaml or theme.yaml outside; reported at the link.
    gateCoreConfig({ cwd, model }, configGate)
    const configFindings = []
    const config = loadConfig(cwd, model.folders.config, configFindings, configGate)
    const pagesDir = path.resolve(cwd, model.folders.pages)
    const pagesInside = checkFolder(
        { guard, cwd, model, key: 'pages', abs: pagesDir }, rootFindings,
    )
    // Only listed to report its links out, like validateSite's page walk.
    if (pagesInside) walkFiles(pagesDir, { ext: '.md', within: guard.root, onSkip: gate })
    const pageGuard = pagesInside ? guard : { exists: () => false }

    // Parse every page first: some rules need the whole site (which pages are
    // the legal pages) before they can judge one page.
    const pages = htmlFiles.map((abs) => {
        const outRel = path.relative(outDir, abs)
        const sourceAbs = sourcePage(outRel, pagesDir, pageGuard)
        return {
            file: rel(cwd, abs),
            source: sourceAbs ? rel(cwd, sourceAbs) : null,
            ignored: sourceAbs ? ignoredRules(sourceAbs) : [],
            url: `/${outRel.split(path.sep).join('/')}`,
            ...parseHtml(fssync.readFileSync(abs, 'utf-8')),
        }
    })

    const origin = ownOrigin(cwd, model, configGate)
    const site = {
        ownHost: origin?.hostname ?? null,
        allowedHosts: new Set(config.allowedHosts),
        legal: config.legal,
        legalPages: new Set(),
        links: createLinkIndex({
            outDir,
            files: outFiles,
            skipped,
            allowedPaths: config.allowedPaths,
            pages,
            basePath: normalizeBasePath(model.appConfig.base_path),
            origin,
        }),
    }
    return { rootFindings, configFindings, config, outFiles, pages, site }
}

/**
 * Whether the rule `id` reports on `page`: its level, the page's
 * `validate_ignore` and `ignore:` in config/validate.yaml.
 */
export const reportsOn = (page, id, { levels, ignore }) =>
    levels[id] !== 'off' && !page.ignored.includes(id) &&
    !isIgnored({ rule: id, file: page.file }, ignore)

/**
 * Check a site's BUILT output for accessibility, privacy, legal-notice,
 * structured-data and link problems a parser can decide.
 * Read-only, like validateSite, but over `dir` (default `public/`) rather than
 * the sources — its HTML, and its CSS and JavaScript for the rules that read
 * them — so it needs a build first and throws when there is no HTML to read.
 *
 * Every rule is a hint and a warning by default; `config/validate.yaml`
 * (`rules: { <id>: error|warning|off }`) promotes or disables rules, names the
 * legal pages (`legal: { imprint|privacy: { <lang>: <path> } }`), the
 * accounted-for third-party hosts (`privacy: { allowed_hosts: [...] }`) and the
 * paths the host adds after the build (`links: { allowed_paths: [...] }`), and a
 * page's frontmatter `validate_ignore: [<id>, …]` silences rules for its output
 * file. Results share validateSite's shape, plus `source` (the page behind the
 * output file, when there is one) and, on a collapsed finding, `files`.
 *
 * Nothing outside `root` is read (path-outside-root, an error `ignore:`
 * cannot silence): an output `dir` outside it is the only finding, and a
 * built file, a source page or a config file (validate.yaml,
 * canonical-links.yaml) that leads out through a symbolic link is reported at
 * the link and left unread — as is a config or pages folder outside it. A
 * theme outside it is validateSite's to report; here it is only left unread.
 *
 * @param {object} [options]
 * @param {string} [options.cwd=process.cwd()] the site
 * @param {string} [options.dir='public'] the built output, relative to `cwd`
 * @param {string} [options.root=cwd] the folder nothing may be read outside
 *     of — a hosted run passes its checkout
 * @param {boolean} [options.trustPackageTheme=true] whether a theme installed
 *     as a package may live outside `root` (`npm link`, a hoisted theme); a
 *     hosted run passes false
 * @returns {Array<{file:string, line:number|null, severity:'error'|'warning',
 *                  rule:string, message:string, source?:string,
 *                  files?:Array<{file:string, line:number|null, source?:string}>}>}
 */
export function validateOutput(options = {}) {
    const { cwd = process.cwd() } = options
    const { rootFindings, configFindings, config, outFiles, pages, site } = readOutput(options)
    if (pages.length === 0) return rootFindings

    const { levels } = config
    const activeRules = OUTPUT_RULES.filter((r) => levels[r.id] !== 'off')
    const htmlRules = activeRules.filter((r) => r.kind !== 'css')
    if (levels['legal-outdated-law'] !== 'off') {
        site.legalPages = findLegalPages(pages, site)
    }

    const findings = []
    for (const page of pages) {
        const { file } = page
        const reports = (id) => reportsOn(page, id, config)
        for (const rule of htmlRules) {
            if (page.ignored.includes(rule.id)) continue
            for (const hit of rule.check({ ...page, site, reports })) {
                findings.push({
                    file,
                    line: hit.line,
                    severity: levels[rule.id],
                    rule: rule.id,
                    message: hit.message,
                    ...(page.source && { source: page.source }),
                })
            }
        }
    }

    // Stylesheets and scripts have no page behind them, so no `source` and no
    // `validate_ignore`: rules on them are set for the whole site in
    // config/validate.yaml only. A `kind: 'css'` rule reads CSS alone; a page
    // rule may also read CSS (`checkCss`) or JavaScript (`checkJs`).
    const textPasses = [
        ['.css', (r) => (r.kind === 'css' ? r.check : r.checkCss)],
        ['.js', (r) => r.checkJs],
    ]
    for (const [ext, handler] of textPasses) {
        const rules = activeRules.filter(handler)
        const files = rules.length ? outFiles.filter((abs) => path.extname(abs) === ext) : []
        for (const abs of files) {
            const text = fssync.readFileSync(abs, 'utf-8')
            for (const rule of rules) {
                for (const hit of handler(rule)({ text, site })) {
                    findings.push({
                        file: rel(cwd, abs),
                        line: hit.line,
                        severity: levels[rule.id],
                        rule: rule.id,
                        message: hit.message,
                    })
                }
            }
        }
    }

    // `ignore` in config/validate.yaml: drop findings on the listed paths
    // before collapsing, so the "on N pages" count matches what is reported.
    const kept = findings.filter((f) => !isIgnored(f, config.ignore))
    return [...rootFindings, ...configFindings, ...collapse(kept)]
}
