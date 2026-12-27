import fssync from 'node:fs'
import path from 'node:path'
import { findAll, findOne } from 'domutils'
import { stripBasePath } from '@nera-static/plugin-utils/urls'

// Where the links of the built pages lead: a URL as written → a path of this
// site, an external URL or nothing to check, and whether the build holds that
// path. Targets are looked up in the list of built files, never on disk, so a
// lookup cannot leave the site root and is case-exact on every file system.
// Only a site with links out of the root needs a look at its folders, too
// (`unreadLookup`).

// The rule id of `checkExternalLinks` (src/external-links.js). Not in
// OUTPUT_RULES, whose rules run without the network.
export const LINK_EXTERNAL_RULE = 'link-external'

// Stands in for the site's own host, which may not be configured.
const PLACEHOLDER = 'https://nera.invalid'
const PLACEHOLDER_HOST = new URL(PLACEHOLDER).hostname

const bare = (host) => host.replace(/^www\./, '')

// The site's own host counts with and without a leading `www.`.
export const isOwnHost = (host, site) =>
    Boolean(site.ownHost) && bare(host) === bare(site.ownHost)

// Decodes each run of escapes on its own: a stray `%`, which browsers leave as
// it is, must not keep the escapes next to it (a space, an umlaut) encoded.
export const decode = (text) => text.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
    try {
        return decodeURIComponent(run)
    } catch {
        return run // not UTF-8
    }
})

const sitePath = (outDir, abs) =>
    `/${path.relative(outDir, abs).split(path.sep).join('/')}`.normalize('NFC')

// The files a path can be served from: `/x` is `x`, `x.html` or
// `x/index.html`, `/x/` is `x/index.html` only.
const candidates = (target) => (target.endsWith('/')
    ? [`${target}index.html`]
    : [target, `${target}.html`, `${target}/index.html`])

// Whether a site path lies at or below one of the `skipped` links, under any
// name its folder has: `walkFiles` reports a link once, also when a second link
// inside the site leads to its folder. A link is therefore known by where it
// lies, its folder's real path plus its name. The lookup goes down from
// `outDir` by the names each folder lists, so it is case-exact and no `..` can
// leave the folder, and it stops at a skipped link without following it. The
// last name is only compared, never opened.
function unreadLookup(outDir, skipped) {
    if (skipped.length === 0) return () => false
    const unread = new Set(skipped.map((abs) =>
        path.join(fssync.realpathSync(path.dirname(abs)), path.basename(abs))))
    return (target) => {
        const names = target.split('/').filter(Boolean)
        try {
            let folder = fssync.realpathSync(outDir)
            for (const [i, name] of names.entries()) {
                const entry = fssync.readdirSync(folder).find((e) => e.normalize('NFC') === name)
                if (!entry) return false
                const location = path.join(folder, entry)
                if (unread.has(location)) return true
                if (i < names.length - 1) folder = fssync.realpathSync(location)
            }
        } catch {
            // A file used as a folder, or a dangling link: nothing below it.
        }
        return false
    }
}

/**
 * The index the `link-*` rules look targets up in.
 *
 * @param {object} options
 * @param {string} options.outDir the built output, absolute
 * @param {string[]} options.files every file in it, absolute
 * @param {string[]} options.skipped the paths in it that lead outside the root,
 *     absolute; whatever lies at or below one counts as existing, because it is
 *     unread and reported already (path-outside-root)
 * @param {string[]} options.allowedPaths the site paths the host adds after
 *     the build (`links.allowed_paths`), without a trailing slash
 * @param {Array<{ url: string, document: object }>} options.pages the parsed
 *     HTML files
 * @param {string} options.basePath normalised, `''` or `'/sub'`
 * @param {URL|null} options.origin the site's own origin, when configured
 */
export function createLinkIndex({
    outDir, files, skipped, allowedPaths, pages, basePath, origin,
}) {
    const built = new Set(files.map((abs) => sitePath(outDir, abs)))
    const isUnread = unreadLookup(outDir, skipped)
    const pageByPath = new Map(pages.map((page) => [page.url.normalize('NFC'), page]))
    const base = decode(basePath).normalize('NFC')
    const site = { ownHost: origin?.hostname }
    const bases = new Map()
    const ids = new Map()

    const hasFile = (target) => built.has(target) || isUnread(target)

    // The URL relative links on a page start from: its own, or `<base href>`.
    function baseUrl({ url, document }) {
        if (!bases.has(url)) {
            const own = PLACEHOLDER +
                `${base}${url}`.split('/').map(encodeURIComponent).join('/')
            const el = findOne((e) => e.name === 'base' && 'href' in e.attribs, document.children)
            const href = el?.attribs.href ?? ''
            bases.set(url, URL.canParse(href, own) ? new URL(href, own).href : own)
        }
        return bases.get(url)
    }

    return {
        /** The site's `base_path` in the spelling of a resolved path. */
        basePath: base,

        /**
         * Where `href` on `page` leads: `{ path, fragments }` for a path of this
         * site (decoded, without `base_path` and query; `fragments` holds the
         * spellings of the jump target an `id` may match, empty without one),
         * `{ external }` with the absolute URL of another site, or null when
         * there is nothing to check (another scheme, a URL that does not parse).
         */
        resolve(href, page) {
            const from = baseUrl(page)
            if (!URL.canParse(href, from)) return null
            const url = new URL(href, from)
            if (!['http:', 'https:'].includes(url.protocol)) return null

            const relative = url.hostname === PLACEHOLDER_HOST
            const own = relative ||
                (isOwnHost(url.hostname, site) && url.port === origin.port)
            if (!own) return { external: url.href }

            const full = decode(url.pathname).normalize('NFC')
            if (base && full !== base && !full.startsWith(`${base}/`)) {
                // Another site on the same host; nothing to request when the
                // site does not say which host that is.
                if (!relative) return { external: url.href }
                return origin
                    ? { external: new URL(url.pathname + url.search + url.hash, origin).href }
                    : null
            }

            // `:~:` starts a text fragment, an instruction to the browser.
            const [raw] = url.hash.slice(1).split(':~:')
            const [written] = href.slice(href.indexOf('#') + 1).split(':~:')
            return {
                path: stripBasePath(full, base),
                fragments: raw ? [...new Set([decode(raw), raw, written])] : [],
            }
        },

        /** Whether the build holds exactly this file. */
        hasFile,

        /** Whether the build holds a page or file served at `target`. */
        exists: (target) => candidates(target).some(hasFile),

        /**
         * Whether the host adds `target` after the build
         * (`links.allowed_paths`). A `..` left in it was written encoded
         * (`%2F..%2F`) and may lead out of the allowed path.
         */
        isAllowed: (target) => !target.split('/').includes('..') &&
            allowedPaths.some((p) => target === p || target.startsWith(`${p}/`)),

        /** The parsed page served at `target`, or null (missing, or not HTML). */
        page(target) {
            const file = candidates(target).find(hasFile)
            return pageByPath.get(file) ?? null
        },

        /** Whether `page` has a jump target (`id` or `a[name]`) called `name`. */
        hasTarget(page, name) {
            if (!ids.has(page.url)) {
                ids.set(page.url, new Set(findAll(() => true, page.document.children)
                    .flatMap((el) => [el.attribs.id, el.name === 'a' && el.attribs.name])
                    .filter(Boolean)))
            }
            return ids.get(page.url).has(name)
        },
    }
}
