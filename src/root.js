import fssync from 'node:fs'
import path from 'node:path'
import YAML, { LineCounter, isAlias, isMap, isScalar } from 'yaml'
import { isInsideReal } from '@nera-static/plugin-utils/files'

// The root guard of one `validateSite` run: the validator opens and probes no
// path outside the site. In a hosted run (Nera Pro, the MCP server) the site is
// a checkout of a user's repository, so a `layout:`, an `include`, a configured
// folder or a symbolic link must not reveal whether a file of the server
// exists, nor quote its lines. Such a path is one `path-outside-root` error,
// which quotes the value as written, never the resolved path or anything read.

export const OUTSIDE_ROOT_RULE = 'path-outside-root'

const rel = (cwd, abs) => path.relative(cwd, abs).split(path.sep).join('/')

// Whether the operating system can tell where `abs` leads: `isInsideReal` of a
// path in itself is false only when its real path cannot be resolved (an
// ancestor that cannot be searched, a file used as a folder, a link loop).
const resolvable = (abs) => isInsideReal(abs, abs)

// The nearest ancestor of `abs` whose real path can be resolved (the file
// system root always can), and its child on the way to `abs`: the first
// component that cannot be resolved.
function resolvableAncestor(abs) {
    let child = abs
    let current = path.dirname(abs)
    while (!resolvable(current) && path.dirname(current) !== current) {
        child = current
        current = path.dirname(current)
    }
    return { ancestor: current, child }
}

// Whether `abs` is a symbolic link; false when it cannot be told (`lstat`
// itself fails below an unsearchable folder).
function isLink(abs) {
    try {
        return fssync.lstatSync(abs).isSymbolicLink()
    } catch {
        return false
    }
}

/**
 * The guard for a site at `cwd` that must not leave `root`. A theme resolved
 * from a package (`model.theme.package`) is trusted as a second root, so an
 * `npm link`ed or hoisted theme package keeps working; a local theme is not.
 * With `trustPackageTheme: false` no theme is: also when `model` holds one
 * outside, as a core older than 4.24.0, which ignores the option, returns it.
 *
 * `inside(abs)` is false only for a path that leads outside every allowed
 * root, links followed. A path that cannot be resolved (`EACCES`, `ENOTDIR`)
 * counts as inside when its nearest resolvable ancestor is and the first
 * component below that is no link: it cannot be read either, so the checks
 * report it as missing, never as outside the site.
 *
 * @param {{ cwd: string, root: string, model: { theme?: object|null },
 *     trustPackageTheme?: boolean }} options
 */
export function createRootGuard({ cwd, root, model, trustPackageTheme = true }) {
    const allowed = [path.resolve(cwd, root)]
    if (trustPackageTheme && model.theme?.package) allowed.push(model.theme.root)
    const within = (abs) => allowed.some((r) => isInsideReal(r, abs))

    const inside = (target) => {
        const abs = path.resolve(cwd, target)
        if (within(abs)) return true
        if (resolvable(abs)) return false
        // A link that cannot be resolved may point anywhere (into a folder
        // outside that cannot be searched, a loop): fail closed.
        const { ancestor, child } = resolvableAncestor(abs)
        return !isLink(child) && within(ancestor)
    }

    return {
        root: allowed[0],
        inside,
        // `existsSync` that never probes outside the allowed roots.
        exists: (abs) => inside(abs) && fssync.existsSync(abs),
    }
}

/**
 * A `path-outside-root` finding. `ignore:` in config/validate.yaml cannot
 * silence it: in a hosted run that file is the user's too.
 *
 * @param {string} file site-relative
 * @param {number|null} line
 * @param {string} message
 */
export const outsideRoot = (file, line, message) => ({
    file,
    line,
    severity: 'error',
    rule: OUTSIDE_ROOT_RULE,
    message,
})

/**
 * Parse a YAML file once and look up the lines of its keys. The returned
 * function gives the 1-based line of the key at `steps` (map keys, outermost
 * first, aliases followed), or null when the file cannot be read or the key is
 * not there. The caller has checked `abs` against the root guard.
 *
 * @param {string} abs
 * @returns {(steps: string[]) => number|null}
 */
export function yamlKeyLines(abs) {
    let doc
    const lineCounter = new LineCounter()
    try {
        doc = YAML.parseDocument(fssync.readFileSync(abs, 'utf-8'), { lineCounter })
    } catch {
        return () => null
    }
    return (steps) => {
        let node = doc.contents
        let line = null
        for (const step of steps) {
            if (!isMap(node)) return null
            const pair = node.items.find((p) => isScalar(p.key) && String(p.key.value) === step)
            if (!pair?.key?.range) return null
            line = lineCounter.linePos(pair.key.range[0]).line
            node = isAlias(pair.value) ? pair.value.resolve(doc) : pair.value
        }
        return line
    }
}

// The site's config/app.yaml, absolute.
const appYamlPath = (cwd, model) =>
    path.resolve(cwd, model.folders.config, 'app.yaml')

/**
 * The 1-based line of the key at `steps` in the site's config/app.yaml, or
 * null when the file leads outside the root (it is never opened then), cannot
 * be read or lacks the key.
 *
 * @param {{ guard: ReturnType<typeof createRootGuard>, cwd: string,
 *     model: { folders: { config: string } } }} options
 * @param {string[]} steps map keys, outermost first
 * @returns {number|null}
 */
export function appKeyLine({ guard, cwd, model }, steps) {
    const appYaml = appYamlPath(cwd, model)
    return guard.inside(appYaml) ? yamlKeyLines(appYaml)(steps) : null
}

/**
 * The gate every file a run reads goes through: `gate(abs)` is true when the
 * file stays inside the root and may be opened. Otherwise it is false, and the
 * file is reported once, at itself with line null — it is a symbolic link, or
 * lies below one, that leads out. The finding says only that the link points
 * outside: telling whether the build would read it (a page, or an image next
 * to it) would mean probing the target.
 *
 * It is also the `onSkip` of `walkFiles({ within })`, which hands it each
 * link out it skips (by its absolute path), so a walk reports what it leaves
 * out without a second walk of its own.
 *
 * @param {{ guard: ReturnType<typeof createRootGuard>, cwd: string }} options
 * @param {Array<object>} findings
 * @returns {(abs: string) => boolean}
 */
export function createFileGate({ guard, cwd }, findings) {
    const reported = new Set()
    return (abs) => {
        if (guard.inside(abs)) return true
        if (!reported.has(abs)) {
            reported.add(abs)
            const shown = rel(cwd, abs)
            findings.push(outsideRoot(shown, null,
                `${shown} points outside the site through a symbolic link — ` +
                'the validator does not read it; replace the link with the ' +
                'file or folder itself'))
        }
        return false
    }
}

/**
 * Report the config files core reads itself that lead outside the site:
 * `app.yaml` when core left it unread (`model.appConfigOutsideRoot`), and the
 * site's `theme.yaml` when there is a theme to merge it into — core treats
 * such a file as absent, without a word. Both go through `configGate`, so a
 * config folder outside (already reported) adds nothing.
 *
 * @param {{ cwd: string, model: object }} options
 * @param {(abs: string) => boolean} configGate
 */
export function gateCoreConfig({ cwd, model }, configGate) {
    const config = path.resolve(cwd, model.folders.config)
    if (model.appConfigOutsideRoot) configGate(path.join(config, 'app.yaml'))
    if (model.theme) configGate(path.join(config, 'theme.yaml'))
}

/**
 * Check a site folder (`config`, `views`, `pages`, `data`): true when it
 * stays inside the root, else one `path-outside-root` finding and false — the
 * caller then skips the folder instead of reporting every file it would have
 * read. A folder set in config/app.yaml is reported at its `folders.<key>`
 * line; a default folder that is a symbolic link out is reported at the link.
 *
 * @param {object} options
 * @param {ReturnType<typeof createRootGuard>} options.guard
 * @param {string} options.cwd
 * @param {{ appConfig?: object, folders: { config: string } }} options.model
 * @param {string} options.key the `folders.<key>` setting
 * @param {string} options.abs the folder, absolute
 * @param {Array<object>} findings
 * @returns {boolean}
 */
export function checkFolder({ guard, cwd, model, key, abs }, findings) {
    if (guard.inside(abs)) return true
    const value = model.appConfig?.folders?.[key]
    if (value === undefined) {
        const shown = rel(cwd, abs)
        findings.push(outsideRoot(shown, null,
            `the ${key} folder ${shown} leads outside the site (a symbolic ` +
            'link) — the validator skips it and the build would read files ' +
            'the site does not hold; replace the link with the folder itself'))
        return false
    }
    const appYaml = appYamlPath(cwd, model)
    findings.push(outsideRoot(rel(cwd, appYaml), appKeyLine({ guard, cwd, model }, ['folders', key]),
        `\`folders.${key}: ${value}\` leads outside the site — the validator ` +
        `skips the ${key} folder and the build would read files the site ` +
        'does not hold; point it at a folder inside the site'))
    return false
}
