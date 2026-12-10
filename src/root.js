import fssync from 'node:fs'
import path from 'node:path'
import YAML, { LineCounter, isMap, isScalar } from 'yaml'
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
 *
 * `inside(abs)` is false only for a path that leads outside every allowed
 * root, links followed. A path that cannot be resolved (`EACCES`, `ENOTDIR`)
 * counts as inside when its nearest resolvable ancestor is and the first
 * component below that is no link: it cannot be read either, so the checks
 * report it as missing, never as outside the site.
 *
 * @param {{ cwd: string, root: string, model: { theme?: object|null } }} options
 */
export function createRootGuard({ cwd, root, model }) {
    const allowed = [path.resolve(cwd, root)]
    if (model.theme?.package) allowed.push(model.theme.root)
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

// The 1-based line of the key at `steps` (map keys) in a YAML file, or null
// when the file cannot be read or the key is not there.
function yamlKeyLine(abs, steps) {
    let doc
    const lineCounter = new LineCounter()
    try {
        doc = YAML.parseDocument(fssync.readFileSync(abs, 'utf-8'), { lineCounter })
    } catch {
        return null
    }
    let node = doc.contents
    let line = null
    for (const step of steps) {
        if (!isMap(node)) return null
        const pair = node.items.find((p) => isScalar(p.key) && String(p.key.value) === step)
        if (!pair?.key?.range) return null
        line = lineCounter.linePos(pair.key.range[0]).line
        node = pair.value
    }
    return line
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
    return guard.inside(appYaml) ? yamlKeyLine(appYaml, steps) : null
}

// The consequence a gate names for a source file by default.
const BUILD_READS = ' and the build would read what the site does not hold'

/**
 * The gate every file a run reads goes through: `gate(abs)` is true when the
 * file stays inside the root and may be opened. Otherwise it is false, and the
 * file is reported once, at itself with line null — it is a symbolic link, or
 * lies below one, that leads out.
 *
 * @param {object} options
 * @param {ReturnType<typeof createRootGuard>} options.guard
 * @param {string} options.cwd
 * @param {string} [options.consequence] what reading it would do, after "the
 *     validator does not read it" — validateOutput's built files are read by
 *     no build, so it passes `''`
 * @param {Array<object>} findings
 * @returns {(abs: string) => boolean}
 */
export function createFileGate({ guard, cwd, consequence = BUILD_READS }, findings) {
    const reported = new Set()
    return (abs) => {
        if (guard.inside(abs)) return true
        if (!reported.has(abs)) {
            reported.add(abs)
            const shown = rel(cwd, abs)
            findings.push(outsideRoot(shown, null,
                `${shown} leads outside the site through a symbolic link — ` +
                `the validator does not read it${consequence}; replace the ` +
                'link with the file or folder itself'))
        }
        return false
    }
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

/**
 * Report every symbolic link below `folder` that leads out of the site, at
 * the link, through `gate`: `walkFiles({ within })` skips such a link
 * silently. Only the folder's own tree is listed: a link is never entered
 * (Node's recursive `readdirSync` would enter a linked folder), and the gate
 * decides by the link's real path, so nothing outside is listed or stat'ed.
 * A folder that does not exist (or is no folder) has no links.
 *
 * @param {string} folder absolute, checked to be inside the root
 * @param {(abs: string) => boolean} gate from `createFileGate`
 * @param {{ dotfiles?: boolean }} [options] `dotfiles: false` (the default)
 *     leaves dot files and dot folders out
 */
export function collectLinkFindings(folder, gate, { dotfiles = false } = {}) {
    let entries
    try {
        entries = fssync.readdirSync(folder, { withFileTypes: true })
    } catch {
        return
    }
    for (const entry of entries) {
        if (!dotfiles && entry.name.startsWith('.')) continue
        const abs = path.join(folder, entry.name)
        if (entry.isSymbolicLink()) gate(abs)
        else if (entry.isDirectory()) collectLinkFindings(abs, gate, { dotfiles })
    }
}
