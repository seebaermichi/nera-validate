import { LINK_EXTERNAL_RULE } from './links.js'
import { collapse, readOutput, reportsOn } from './output.js'
import { pageLinks } from './output-rules.js'

// The one part of this package that uses the network, and only when called.

// Names the tool, never the site: a server learns nothing about who checks.
const USER_AGENT = 'nera-validate (link checker)'

// What a server says about a page that is gone. Any other error status may be
// about the request (a login, a bot filter, a rate limit) or pass by itself.
const GONE = [404, 410]

const BROKEN_FIX = 'visitors reach nothing there; fix the `href`, link to another page or remove the link'
const UNCONFIRMED_FIX = 'open it in a browser, and change the link only if it does not work there either'

// One GET, redirects followed, for the status only: the body is cancelled, so
// a large download costs nothing. Resolves to `{ code }` (the HTTP status) or
// `{ error, text }`, never rejects.
async function request(url, { timeout, fetch }) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeout)
    try {
        const response = await fetch(url, {
            headers: { 'user-agent': USER_AGENT },
            redirect: 'follow',
            signal: controller.signal,
        })
        response.body?.cancel().catch(() => {}) // the status is known already
        return { code: response.status }
    } catch (error) {
        if (controller.signal.aborted) {
            return { error: 'TIMEOUT', text: `there was no answer within ${timeout / 1000} seconds` }
        }
        // `fetch` says only "fetch failed" and keeps the reason in `cause`.
        const reason = error.cause ?? error
        if (reason.code === 'ENOTFOUND') {
            // After a redirect the missing host is not the link's own.
            const host = reason.hostname ?? new URL(url).hostname
            return { error: 'ENOTFOUND', text: `the host name \`${host}\` was not found` }
        }
        return { error: 'FAILED', text: `the request failed (${reason.code || reason.message})` }
    } finally {
        clearTimeout(timer)
    }
}

// Request every URL once, at most `concurrency` at a time. Returns a Map of
// URL → result.
async function requestAll(urls, { concurrency, ...options }) {
    const results = new Map()
    const waiting = [...urls]
    const worker = async () => {
        while (waiting.length > 0) {
            const url = waiting.shift()
            results.set(url, await request(url, options))
        }
    }
    const workers = Math.min(waiting.length, Math.max(1, Math.floor(concurrency) || 1))
    await Promise.all(Array.from({ length: workers }, worker))
    return results
}

// The `status` and message of one URL's result, or null when the link works.
// `online` is false when no URL got an HTTP answer: then a host name that was
// not found says more about this machine than about the link.
function grade(url, { code, error, text }, online) {
    const link = `link to \`${url}\``
    if (GONE.includes(code)) {
        return { status: 'broken', message: `${link} is broken: the server answers ${code} — ${BROKEN_FIX}` }
    }
    if (error === 'ENOTFOUND' && online) {
        return { status: 'broken', message: `${link} is broken: ${text} — ${BROKEN_FIX}` }
    }
    if (error === 'ENOTFOUND') {
        return {
            status: 'not-confirmed',
            message: `${link} is not confirmed: ${text}, and no external link of the site got ` +
                'an answer — check the internet connection of this machine and run the check again',
        }
    }
    if (error || code >= 400) {
        return {
            status: 'not-confirmed',
            message: `${link} is not confirmed: ${text ?? `the server answers ${code}`} — ${UNCONFIRMED_FIX}`,
        }
    }
    return null
}

/**
 * Check where a site's built pages link to on OTHER sites. Unlike
 * validateOutput, which never uses the network, this requests every external
 * `<a href>` and `<area href>`: one GET per URL however many pages link to it,
 * redirects followed. It reads the same output with the same options, so it
 * needs a build first and throws when there is no HTML to read.
 *
 * Every finding is a `link-external` warning with the requested `url` (without
 * its `#fragment`) and a `status`: `broken` for 404, 410 and a host name that
 * does not exist, `not-confirmed` for every other error status, a timeout and a
 * failed request — many sites refuse automated requests to pages that work.
 * When no URL gets an answer at all, a missing host name is `not-confirmed`
 * too, because the machine is probably offline.
 *
 * `rules: { link-external: off }`, `ignore:` and a page's `validate_ignore`
 * apply before any request; the level `error` counts as `warning`, because a
 * foreign server must not fail a build. Problems with the configuration or the
 * root are validateOutput's to report.
 *
 * It requests whatever address a page names, addresses in the local network
 * included: a server that checks sites of others must pass a `fetch` that
 * refuses those, or not call this.
 *
 * @param {object} [options]
 * @param {string} [options.cwd=process.cwd()] the site
 * @param {string} [options.dir='public'] the built output, relative to `cwd`
 * @param {string} [options.root=cwd] the folder nothing may be read outside of
 * @param {boolean} [options.trustPackageTheme=true] as in validateOutput
 * @param {number} [options.timeout=10000] milliseconds one URL may take,
 *     redirects included; the result is there by then, but Node's `fetch` lets
 *     a connection attempt to a silent host run on for about 10 seconds, and
 *     the process stays open that long unless the caller exits
 * @param {number} [options.concurrency=8] how many requests run at a time
 * @param {typeof globalThis.fetch} [options.fetch] used for every request
 * @returns {Promise<Array<{file:string, line:number|null, severity:'warning',
 *                  rule:'link-external', message:string, url:string,
 *                  status:'broken'|'not-confirmed', source?:string,
 *                  files?:Array<{file:string, line:number|null, source?:string}>}>>}
 */
export async function checkExternalLinks({
    timeout = 10000, concurrency = 8, fetch = globalThis.fetch, ...options
} = {}) {
    const { config, pages, site } = readOutput(options)

    const links = pages
        .filter((page) => reportsOn(page, LINK_EXTERNAL_RULE, config))
        .flatMap((page) => pageLinks({ ...page, site })
            .filter(({ target }) => target?.external)
            .map(({ el, target }) => {
                const url = new URL(target.external)
                url.hash = ''
                return { page, line: page.lineOf(el), url: url.href }
            }))

    const results = await requestAll(new Set(links.map(({ url }) => url)), { timeout, concurrency, fetch })
    const online = [...results.values()].some(({ code }) => code)

    return collapse(links.flatMap(({ page, line, url }) => {
        const graded = grade(url, results.get(url), online)
        if (!graded) return []
        return [{
            file: page.file,
            line,
            severity: 'warning',
            rule: LINK_EXTERNAL_RULE,
            message: graded.message,
            url,
            status: graded.status,
            ...(page.source && { source: page.source }),
        }]
    }))
}
