import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import path from 'node:path'
import fs from 'node:fs/promises'
import os from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
    validateOutput,
    hasErrors,
    formatResults,
    formatOutputResults,
    OUTPUT_NOTE,
} from '../index.js'

let cwd

// Footer links to the imprint and privacy policy, named so the legal rules'
// link-text heuristic finds them.
const legalFooter =
    '<footer><a href="/imprint.html">Imprint</a> <a href="/privacy.html">Privacy</a></footer>'

// A page the way core writes it (run through `pretty`), with or without `lang`.
// Clean for every default rule: a title, a skip link to one `<main>` with one
// `<h1>`, and links to the legal pages — all on one line, so the lines above
// stay put.
const page = (htmlAttrs = ' lang="en"') =>
    `<!DOCTYPE html>\n<html${htmlAttrs}>\n  <head>\n    <title>T</title>\n  </head>\n  <body>\n` +
    `    <a href="#main">Skip</a><main id="main"><h1>Hi</h1></main>${legalFooter}\n  </body>\n</html>\n`

// A full page around the given head and body markup, one element per line from
// line 1, so a finding's line is easy to predict: the head starts at line 4,
// the body's first child sits at line 6 + the number of head lines. The legal
// footer follows the body markup unless `footer` is false.
const doc = ({
    head = ['<title>T</title>'],
    body = ['<main><h1>Hi</h1></main>'],
    footer = true,
} = {}) =>
    [
        '<!DOCTYPE html>',
        '<html lang="en">',
        '<head>',
        ...head,
        '</head>',
        '<body>',
        ...body,
        ...(footer ? [legalFooter] : []),
        '</body>',
        '</html>',
        '',
    ].join('\n')

async function write(relPath, content) {
    const abs = path.join(cwd, relPath)
    await fs.mkdir(path.dirname(abs), { recursive: true })
    await fs.writeFile(abs, content)
}

// A minimal built site: config, one source page, and its output file.
async function buildSite() {
    await write('config/app.yaml', 'name: Test\nlang: en\n')
    await write('pages/index.md', '---\nlayout: pages/default.pug\n---\n# Hi\n')
    await write('public/index.html', page())
}

beforeEach(async () => {
    cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'nera-validate-output-'))
})

afterEach(async () => {
    await fs.rm(cwd, { recursive: true, force: true })
})

describe('validateOutput', () => {
    it('reports nothing for clean output', async () => {
        await buildSite()
        expect(validateOutput({ cwd })).toEqual([])
    })

    it('throws "build first" when public/ is missing', async () => {
        await write('config/app.yaml', 'name: Test\n')
        expect(() => validateOutput({ cwd })).toThrow(/public\/.*nera build/)
    })

    it('throws "build first" when public/ holds no HTML', async () => {
        await write('public/assets/site.css', 'body {}\n')
        expect(() => validateOutput({ cwd })).toThrow(/nera build/)
    })

    it('reads another output folder via `dir`', async () => {
        await buildSite()
        await write('dist/index.html', page(''))
        const results = validateOutput({ cwd, dir: 'dist' })
        expect(results).toHaveLength(1)
        expect(results[0].file).toBe('dist/index.html')
    })

    describe('a11y-html-lang', () => {
        it('warns on <html> without lang, at its line, mapped to the page', async () => {
            await buildSite()
            await write('public/index.html', page(''))
            const results = validateOutput({ cwd })

            expect(results).toEqual([
                expect.objectContaining({
                    file: 'public/index.html',
                    line: 2,
                    severity: 'warning',
                    rule: 'a11y-html-lang',
                    source: 'pages/index.md',
                }),
            ])
            expect(results[0].message).toContain('no `lang`')
            expect(hasErrors(results)).toBe(false)
        })

        it('warns on an empty lang', async () => {
            await buildSite()
            await write('public/index.html', page(' lang="  "'))
            const [finding] = validateOutput({ cwd })
            expect(finding.rule).toBe('a11y-html-lang')
            expect(finding.message).toContain('an empty `lang`')
        })

        it('warns on a page with no <html> element at all', async () => {
            await buildSite()
            await write('public/fragment.html', '<p>just a fragment</p>\n')
            const [finding] = validateOutput({ cwd })
            expect(finding).toEqual(
                expect.objectContaining({
                    file: 'public/fragment.html',
                    line: null,
                    rule: 'a11y-html-lang',
                }),
            )
        })

        it('stays silent when lang is set', async () => {
            await buildSite()
            await write('public/de/index.html', page(' lang="de"'))
            expect(validateOutput({ cwd })).toEqual([])
        })
    })

    describe('accessibility rules', () => {
        // Build a site whose index page is `html`, enable the rule when it is
        // opt-in, and return that rule's findings only.
        async function check(rule, html, { enable = false } = {}) {
            await buildSite()
            await write('public/index.html', html)
            if (enable) await write('config/validate.yaml', `rules:\n  ${rule}: warning\n`)
            return validateOutput({ cwd }).filter((r) => r.rule === rule)
        }

        it('keeps opt-in rules off until enabled', async () => {
            await buildSite()
            await write('public/index.html', doc({
                body: [
                    '<a href="#main">Skip</a>',
                    '<main id="main"><h1>Hi</h1>',
                    '<a href="/de/" hreflang="de" target="_blank">Deutsch</a></main>',
                ],
            }))
            await write('public/site.css', 'html { scroll-behavior: smooth; }\n')
            expect(validateOutput({ cwd })).toEqual([])
        })

        describe('a11y-title', () => {
            it('warns on a missing <title>', async () => {
                const [hit, ...rest] = await check('a11y-title', doc({ head: ['<meta charset="utf-8">'] }))
                expect(rest).toEqual([])
                expect(hit).toEqual(expect.objectContaining({ line: 3, severity: 'warning' }))
                expect(hit.message).toContain('no `<title>`')
                expect(hit.message).toContain('WCAG 2.4.2')
            })

            it('warns on an empty <title>', async () => {
                const [hit] = await check('a11y-title', doc({ head: ['<title>  </title>'] }))
                expect(hit.line).toBe(4)
                expect(hit.message).toContain('an empty `<title>`')
            })

            it('stays silent with a title', async () => {
                expect(await check('a11y-title', doc())).toEqual([])
            })
        })

        describe('a11y-h1', () => {
            it('warns on no <h1>', async () => {
                const [hit] = await check('a11y-h1', doc({ body: ['<main><h2>Hi</h2></main>'] }))
                expect(hit.line).toBe(6)
                expect(hit.message).toContain('no `<h1>`')
            })

            it('warns once on several <h1>, at the second', async () => {
                const hits = await check('a11y-h1', doc({
                    body: ['<main>', '<h1>A</h1>', '<h1>B</h1>', '<h1>C</h1>', '</main>'],
                }))
                expect(hits).toHaveLength(1)
                expect(hits[0].line).toBe(9)
                expect(hits[0].message).toContain('more than one `<h1>`')
            })

            it('stays silent with exactly one', async () => {
                expect(await check('a11y-h1', doc())).toEqual([])
            })
        })

        describe('a11y-heading-skip', () => {
            it('warns on each jump down, at the heading that skips', async () => {
                const hits = await check('a11y-heading-skip', doc({
                    body: ['<main>', '<h1>A</h1>', '<h3>B</h3>', '<h4>C</h4>', '<h6>D</h6>', '</main>'],
                }))
                expect(hits.map((h) => h.line)).toEqual([9, 11])
                expect(hits[0].message).toContain('from `<h1>` to `<h3>`')
                expect(hits[1].message).toContain('from `<h4>` to `<h6>`')
            })

            it('stays silent on steps of one and on any step back up', async () => {
                expect(await check('a11y-heading-skip', doc({
                    body: ['<main>', '<h1>A</h1>', '<h2>B</h2>', '<h3>C</h3>', '<h2>D</h2>', '</main>'],
                }))).toEqual([])
            })
        })

        describe('a11y-img-alt', () => {
            it('warns on <img> without alt', async () => {
                const [hit] = await check('a11y-img-alt', doc({
                    body: ['<main><h1>Hi</h1>', '<img src="/logo.png">', '</main>'],
                }))
                expect(hit.line).toBe(8)
                expect(hit.message).toContain('`<img src="/logo.png">` has no `alt`')
            })

            it('accepts alt="" (decorative) and real alt text', async () => {
                expect(await check('a11y-img-alt', doc({
                    body: ['<main><h1>Hi</h1>', '<img src="a.png" alt="">', '<img src="b.png" alt="B"></main>'],
                }))).toEqual([])
            })
        })

        describe('a11y-form-label', () => {
            it('warns on fields with no label', async () => {
                const hits = await check('a11y-form-label', doc({
                    body: [
                        '<main><h1>Hi</h1>',
                        '<input type="email" name="email">',
                        '<select name="topic"></select>',
                        '<textarea id="msg"></textarea>',
                        '<label for="other">Other</label>',
                        '</main>',
                    ],
                }))
                expect(hits.map((h) => h.line)).toEqual([8, 9, 10])
                expect(hits[0].message).toContain('`<input type="email" name="email">` has no label')
            })

            it('accepts every labelling technique and skips fields that need none', async () => {
                expect(await check('a11y-form-label', doc({
                    body: [
                        '<main><h1>Hi</h1>',
                        '<label for="a">A</label><input id="a">',
                        '<label>B <input name="b"></label>',
                        '<input aria-label="C">',
                        '<span id="dl">D</span><textarea aria-labelledby="dl"></textarea>',
                        '<input type="hidden" name="h"><input type="submit"><input type="button" value="x">',
                        '</main>',
                    ],
                }))).toEqual([])
            })
        })

        describe('a11y-link-name', () => {
            it('warns on a link with no name', async () => {
                const [hit] = await check('a11y-link-name', doc({
                    body: ['<main><h1>Hi</h1>', '<a href="https://example.org/"><img src="x.svg"></a>', '</main>'],
                }))
                expect(hit.line).toBe(8)
                expect(hit.message).toContain('link `<a href="https://example.org/">` has no text')
            })

            it('accepts text, aria-label, image alt; ignores <a> without href', async () => {
                expect(await check('a11y-link-name', doc({
                    body: [
                        '<main><h1>Hi</h1>',
                        '<a href="/a">A</a>',
                        '<a href="/b" aria-label="B"></a>',
                        '<a href="/c"><img src="c.png" alt="C"></a>',
                        '<a id="anchor"></a>',
                        '</main>',
                    ],
                }))).toEqual([])
            })
        })

        describe('a11y-main', () => {
            it('warns on no <main>', async () => {
                const [hit] = await check('a11y-main', doc({ body: ['<div><h1>Hi</h1></div>'] }))
                expect(hit.line).toBe(6)
                expect(hit.message).toContain('no `<main>`')
            })

            it('warns on more than one, at the second', async () => {
                const [hit] = await check('a11y-main', doc({
                    body: ['<main><h1>Hi</h1></main>', '<div role="main"></div>'],
                }))
                expect(hit.line).toBe(8)
                expect(hit.message).toContain('more than one `<main>`')
            })

            it('stays silent with one', async () => {
                expect(await check('a11y-main', doc())).toEqual([])
            })
        })

        describe('a11y-skip-link', () => {
            it('warns when the first focusable element is not a skip link', async () => {
                const [hit] = await check('a11y-skip-link', doc({
                    body: ['<header>', '<a href="/">Home</a>', '</header>', '<main><h1>Hi</h1></main>'],
                }))
                expect(hit.line).toBe(8)
                expect(hit.message).toContain('not a skip link')
            })

            it('warns when the skip link has no target', async () => {
                const [hit] = await check('a11y-skip-link', doc({
                    body: ['<a href="#content">Skip</a>', '<main id="main"><h1>Hi</h1></main>'],
                }))
                expect(hit.message).toContain('`#content`, but no element has `id="content"`')
            })

            it('accepts a skip link to an existing id, past unfocusable markup', async () => {
                expect(await check('a11y-skip-link', doc({
                    body: [
                        '<a name="top"></a><a href="/x" tabindex="-1">x</a>',
                        '<a class="skip" href="#main">Skip</a>',
                        '<nav><a href="/">Home</a></nav>',
                        '<main id="main"><h1>Hi</h1></main>',
                    ],
                }))).toEqual([])
            })

            it('stays silent on a page with nothing focusable', async () => {
                expect(await check('a11y-skip-link', doc({ footer: false }))).toEqual([])
            })
        })

        describe('a11y-nav-name', () => {
            it('warns on each unnamed <nav> when there are several', async () => {
                const hits = await check('a11y-nav-name', doc({
                    body: [
                        '<nav aria-label="Main"></nav>',
                        '<nav></nav>',
                        '<main><h1>Hi</h1></main>',
                        '<nav></nav>',
                    ],
                }))
                expect(hits.map((h) => h.line)).toEqual([8, 10])
            })

            it('stays silent on a single <nav>, named or not, and on named ones', async () => {
                expect(await check('a11y-nav-name', doc({
                    body: ['<nav></nav>', '<main><h1>Hi</h1></main>'],
                }))).toEqual([])
                await fs.rm(cwd, { recursive: true, force: true })
                expect(await check('a11y-nav-name', doc({
                    body: [
                        '<nav aria-label="Main"></nav>',
                        '<span id="f">Footer</span><nav aria-labelledby="f"></nav>',
                        '<main><h1>Hi</h1></main>',
                    ],
                }))).toEqual([])
            })
        })

        describe('a11y-duplicate-id', () => {
            it('warns once per repeated id, at its second use', async () => {
                const hits = await check('a11y-duplicate-id', doc({
                    body: [
                        '<main id="x"><h1>Hi</h1>',
                        '<p id="x"></p>',
                        '<p id="x"></p>',
                        '</main>',
                    ],
                }))
                expect(hits).toHaveLength(1)
                expect(hits[0].line).toBe(8)
                expect(hits[0].message).toContain('`id="x"` is used more than once')
            })

            it('stays silent on unique ids', async () => {
                expect(await check('a11y-duplicate-id', doc({
                    body: ['<main id="a"><h1 id="b">Hi</h1></main>'],
                }))).toEqual([])
            })
        })

        describe('a11y-viewport-zoom', () => {
            it('warns when zoom is blocked', async () => {
                const [hit] = await check('a11y-viewport-zoom', doc({
                    head: [
                        '<title>T</title>',
                        '<meta name="viewport" content="width=device-width, maximum-scale=1.0, user-scalable=no">',
                    ],
                }))
                expect(hit.line).toBe(5)
                expect(hit.message).toContain('`user-scalable=no` and `maximum-scale=1.0`')
            })

            it('accepts a viewport that allows zoom to 200%', async () => {
                expect(await check('a11y-viewport-zoom', doc({
                    head: [
                        '<title>T</title>',
                        '<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=5">',
                    ],
                }))).toEqual([])
            })
        })

        describe('a11y-link-lang (opt-in)', () => {
            it('warns on hreflang with no matching lang', async () => {
                const [hit] = await check('a11y-link-lang', doc({
                    body: ['<main><h1>Hi</h1>', '<a href="/de/" hreflang="de">Deutsch</a>', '</main>'],
                }), { enable: true })
                expect(hit.line).toBe(8)
                expect(hit.message).toContain('`hreflang="de"` but no matching `lang`')
                expect(hit.message).toContain('WCAG 3.1.2')
            })

            it('accepts lang on the link, an ancestor or inside it', async () => {
                expect(await check('a11y-link-lang', doc({
                    body: [
                        '<main><h1>Hi</h1>',
                        '<a href="/de/" hreflang="de" lang="de">Deutsch</a>',
                        '<span lang="es"><a href="/es/" hreflang="es-ES">Español</a></span>',
                        '<a href="/fr/" hreflang="fr"><span lang="fr">Français</span></a>',
                        '<a href="/" hreflang="x-default">Home</a>',
                        '</main>',
                    ],
                }), { enable: true })).toEqual([])
            })
        })

        describe('a11y-target-blank (opt-in)', () => {
            it('warns on target="_blank"', async () => {
                const [hit] = await check('a11y-target-blank', doc({
                    body: ['<main><h1>Hi</h1>', '<a href="https://example.org/" target="_blank">Ex</a>', '</main>'],
                }), { enable: true })
                expect(hit.line).toBe(8)
                expect(hit.message).toContain('opens a new window')
            })

            it('stays silent on links without it', async () => {
                expect(await check('a11y-target-blank', doc({
                    body: ['<main><h1>Hi</h1>', '<a href="/x" target="_self">X</a>', '</main>'],
                }), { enable: true })).toEqual([])
            })
        })

        describe('a11y-reduced-motion (opt-in, CSS)', () => {
            const enabled = 'rules:\n  a11y-reduced-motion: warning\n'

            it('warns on motion with no reduced-motion query, at the line, without source', async () => {
                await buildSite()
                await write('config/validate.yaml', enabled)
                await write('public/assets/site.css',
                    '/* animation: spin 1s; */\nbody { margin: 0; }\n.x {\n  animation: spin 1s;\n}\nhtml { scroll-behavior: smooth; }\n')
                const results = validateOutput({ cwd })

                expect(results).toEqual([
                    expect.objectContaining({
                        file: 'public/assets/site.css',
                        line: 4,
                        severity: 'warning',
                        rule: 'a11y-reduced-motion',
                    }),
                ])
                expect(results[0]).not.toHaveProperty('source')
                expect(results[0].message).toContain('`scroll-behavior: smooth` and `animation`')
            })

            it('stays silent with a prefers-reduced-motion query, or without motion', async () => {
                await buildSite()
                await write('config/validate.yaml', enabled)
                await write('public/a.css',
                    'html { scroll-behavior: smooth; }\n@media (prefers-reduced-motion: reduce) { html { scroll-behavior: auto; } }\n')
                await write('public/b.css', '.x { animation: none; }\n/* scroll-behavior: smooth */\n')
                expect(validateOutput({ cwd })).toEqual([])
            })

            it('collapses the same finding across stylesheets', async () => {
                await buildSite()
                await write('config/validate.yaml', enabled)
                await write('public/a.css', 'html { scroll-behavior: smooth; }\n')
                await write('public/b.css', 'html { scroll-behavior: smooth; }\n')
                const results = validateOutput({ cwd })
                expect(results).toHaveLength(1)
                expect(results[0].files).toHaveLength(2)
            })
        })
    })

    describe('privacy and legal rules', () => {
        // Build a site whose index page is `html`, with `config` as
        // config/validate.yaml, and return the given rule's findings only.
        async function check(rule, html, { config } = {}) {
            await buildSite()
            await write('public/index.html', html)
            if (config) await write('config/validate.yaml', config)
            return validateOutput({ cwd }).filter((r) => r.rule === rule)
        }
        const thirdParty = () =>
            validateOutput({ cwd }).filter((r) => r.rule === 'privacy-third-party')

        describe('privacy-third-party', () => {
            it('warns once per third-party host, at its first use, naming known hosts', async () => {
                const hits = await check('privacy-third-party', doc({
                    head: [
                        '<title>T</title>',
                        '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter">',
                        '<script src="https://cdn.example.org/a.js"></script>',
                    ],
                    body: [
                        '<main><h1>Hi</h1>',
                        '<img src="//cdn.example.org/b.png" alt="">',
                        '<img srcset="/x.png 1x, https://img.example.net/x@2x.png 2x" alt="">',
                        '<iframe src="https://www.youtube.com/embed/abc"></iframe>',
                        '</main>',
                    ],
                }))
                expect(hits.map((h) => [h.line, h.message.split(' — ')[0]])).toEqual([
                    [5, 'loads Google Fonts from fonts.googleapis.com'],
                    [6, 'loads cdn.example.org'],
                    [11, 'loads img.example.net'],
                    [12, 'loads a YouTube embed from www.youtube.com'],
                ])
                expect(hits[0].message).toContain('sends the visitor\'s IP address')
                expect(hits[0].message).toContain('LG München I, 3 O 17493/20')
                expect(hits[1].message).toContain('privacy.allowed_hosts')
                expect(hits[0].source).toBe('pages/index.md')
            })

            it('ignores relative URLs, plain links, non-resource <link>s and data: URLs', async () => {
                expect(await check('privacy-third-party', doc({
                    head: [
                        '<title>T</title>',
                        '<link rel="stylesheet" href="/css/site.css">',
                        '<link rel="canonical" href="https://other.example/x">',
                        '<link rel="alternate" hreflang="de" href="https://other.example/de/">',
                    ],
                    body: [
                        '<main><h1>Hi</h1>',
                        '<a href="https://github.com/seebaermichi/nera">GitHub</a>',
                        '<img src="data:image/png;base64,AAAA" alt="">',
                        '<script src="../js/app.js"></script>',
                        '</main>',
                    ],
                }))).toEqual([])
            })

            it('treats the origin in app.yaml as the site\'s own, with or without www.', async () => {
                await buildSite()
                await write('config/app.yaml', 'name: Test\norigin: https://example.com\n')
                await write('public/index.html', doc({
                    head: [
                        '<title>T</title>',
                        '<link rel="icon" href="https://www.example.com/favicon.svg">',
                        '<script src="https://example.com/a.js"></script>',
                    ],
                }))
                expect(thirdParty()).toEqual([])
            })

            it('falls back to app_origin in config/canonical-links.yaml; app.yaml wins', async () => {
                await buildSite()
                await write('config/canonical-links.yaml', 'app_origin: https://nera.js.org\n')
                await write('public/index.html', doc({
                    head: ['<title>T</title>', '<link rel="icon" href="https://nera.js.org/favicon.svg">'],
                }))
                expect(thirdParty()).toEqual([])

                await write('config/app.yaml', 'name: Test\norigin: https://example.com\n')
                const [hit] = thirdParty()
                expect(hit.message).toMatch(/^loads nera\.js\.org/)
            })

            it('reads app_origin with a trailing slash; a broken canonical-links.yaml means no origin', async () => {
                await buildSite()
                await write('config/canonical-links.yaml', 'app_origin: https://x.example/\n')
                await write('public/index.html', doc({
                    head: ['<title>T</title>', '<link rel="icon" href="https://x.example/favicon.svg">'],
                }))
                expect(thirdParty()).toEqual([])

                await write('config/canonical-links.yaml', 'app_origin: [https://x.example\n')
                const [hit] = thirdParty()
                expect(hit.message).toMatch(/^loads x\.example/)
            })

            it('without an origin, counts every absolute URL as third-party', async () => {
                const [hit] = await check('privacy-third-party', doc({
                    head: ['<title>T</title>', '<link rel="icon" href="https://example.com/favicon.svg">'],
                }))
                expect(hit.message).toMatch(/^loads example\.com/)
            })

            it('skips hosts listed under privacy.allowed_hosts', async () => {
                expect(await check('privacy-third-party', doc({
                    head: ['<title>T</title>', '<script src="https://cdn.example.org/a.js"></script>'],
                }), { config: 'privacy:\n  allowed_hosts:\n    - CDN.example.org\n' })).toEqual([])
            })

            it('reads @import, url() and @font-face in CSS, without source', async () => {
                await buildSite()
                await write('public/css/site.css', [
                    '/* @import url("https://commented.example/x.css"); */',
                    '@import "https://fonts.googleapis.com/css2?family=Inter";',
                    '.a { background: url(/img/a.png); }',
                    '@font-face {',
                    '  src: url(\'https://cdn.example.org/f.woff2\') format("woff2");',
                    '}',
                    '.b { background: url("https://cdn.example.org/b.png"); }',
                    '',
                ].join('\n'))
                const hits = validateOutput({ cwd })
                expect(hits.map((h) => [h.file, h.line, h.message.split(' — ')[0]])).toEqual([
                    ['public/css/site.css', 2, 'loads Google Fonts from fonts.googleapis.com'],
                    ['public/css/site.css', 5, 'loads cdn.example.org'],
                ])
                expect(hits[0]).not.toHaveProperty('source')
            })

            it('skips scripts the browser does not run, and reads only live URLs', async () => {
                expect(await check('privacy-third-party', doc({
                    head: [
                        '<title>T</title>',
                        '<script type="text/plain" src="https://hand.example/a.js"></script>',
                        '<script type="application/ld+json" src="https://ld.example/x.json"></script>',
                        '<script type="importmap" src="https://map.example/m.json"></script>',
                        '<script type="text/javascript; charset=utf-8" src="https://param.example/a.js"></script>',
                        '<script language="vbscript" src="https://vb.example/a.vbs"></script>',
                    ],
                    body: [
                        '<main><h1>Hi</h1>',
                        // plugin-consent's gated markup (its ROADMAP, "Markup contract")
                        '<script type="text/plain" data-consent="analytics" ' +
                            'data-src="https://www.googletagmanager.com/gtag/js?id=G-1"></script>',
                        '<script type="text/plain" data-consent="analytics">gtag(\'js\')</script>',
                        '<script type="text/plain" data-consent="analytics" data-type="module" ' +
                            'data-src="https://cdn.example.org/m.js"></script>',
                        '<iframe data-consent="youtube" hidden ' +
                            'data-consent-src="https://www.youtube-nocookie.com/embed/abc"></iframe>',
                        '<video data-consent="media" hidden controls ' +
                            'data-consent-poster="https://media.example/p.jpg">',
                        '<source data-consent-src="https://media.example/v.mp4" type="video/mp4">',
                        '<track kind="captions" data-consent-src="https://media.example/v.vtt">',
                        '</video>',
                        '<embed data-consent="media" hidden data-consent-src="https://media.example/a.swf">',
                        '<object data-consent="media" hidden data-consent-data="https://media.example/a.pdf"></object>',
                        '</main>',
                    ],
                }))).toEqual([])
            })

            it('runs scripts whatever the case and whitespace of a JavaScript type', async () => {
                const hits = await check('privacy-third-party', doc({
                    head: [
                        '<title>T</title>',
                        '<script type="" src="https://empty.example/a.js"></script>',
                        '<script type=" Module " src="https://module.example/a.js"></script>',
                        '<script type="TEXT/JavaScript" src="https://case.example/a.js"></script>',
                        '<script type="application/x-javascript" src="https://legacy.example/a.js"></script>',
                        '<script language="JavaScript" src="https://lang.example/a.js"></script>',
                    ],
                }))
                expect(hits.map((h) => h.message.split(' — ')[0])).toEqual([
                    'loads empty.example',
                    'loads module.example',
                    'loads case.example',
                    'loads legacy.example',
                    'loads lang.example',
                ])
            })

            it('reads <embed src>, <object data> and <track src>', async () => {
                const hits = await check('privacy-third-party', doc({
                    body: [
                        '<main><h1>Hi</h1>',
                        '<embed src="https://embed.example/a.swf">',
                        '<object data="https://object.example/a.pdf"></object>',
                        '<video src="/v.mp4"><track kind="captions" src="https://track.example/v.vtt"></video>',
                        '</main>',
                    ],
                }))
                expect(hits.map((h) => [h.line, h.message.split(' — ')[0]])).toEqual([
                    [8, 'loads embed.example'],
                    [9, 'loads object.example'],
                    [10, 'loads track.example'],
                ])
            })

            it('adds the consent hint when a host\'s first use can be consent-gated', async () => {
                const gate = 'gate the element with `data-consent`'
                const hits = await check('privacy-third-party', doc({
                    head: [
                        '<title>T</title>',
                        '<link rel="stylesheet" href="https://css.example/a.css">',
                        '<script src="https://script.example/a.js"></script>',
                    ],
                    body: [
                        '<main><h1>Hi</h1>',
                        '<img src="https://img.example/a.png" alt="">',
                        '<picture><source srcset="https://picture.example/a.avif"><img src="/a.png" alt=""></picture>',
                        '<iframe src="https://www.youtube.com/embed/abc"></iframe>',
                        '<embed src="https://embed.example/a.swf">',
                        '<object data="https://object.example/a.pdf"></object>',
                        '<video poster="https://video.example/p.jpg"></video>',
                        '<audio><source src="https://audio.example/a.mp3"></audio>',
                        '<video><track kind="captions" src="https://track.example/v.vtt"></video>',
                        // first use decides: an img, then a script on the same host
                        '<img src="https://both.example/a.png" alt="">',
                        '<script src="https://both.example/a.js"></script>',
                        '</main>',
                    ],
                }))
                expect(hits.map((h) => [h.message.split(' — ')[0], h.message.includes(gate)])).toEqual([
                    ['loads css.example', false],
                    ['loads script.example', true],
                    ['loads img.example', false],
                    ['loads picture.example', false],
                    ['loads a YouTube embed from www.youtube.com', true],
                    ['loads embed.example', true],
                    ['loads object.example', true],
                    ['loads video.example', true],
                    ['loads audio.example', true],
                    ['loads track.example', true],
                    ['loads both.example', false],
                ])
                expect(hits[4].message).toContain(
                    'consider a click-to-load placeholder (Art. 6 DSGVO, § 25 TDDDG), ' +
                    'e.g. gate the element with `data-consent` (the markup of ' +
                    '@nera-static/plugin-consent), or list the host')
            })

            it('gives no consent hint for CSS url() and @import', async () => {
                await buildSite()
                await write('public/css/site.css',
                    '@import "https://css.example/a.css";\n.a { background: url(https://img.example/a.png); }\n')
                const hits = thirdParty()
                expect(hits).toHaveLength(2)
                for (const h of hits) expect(h.message).not.toContain('data-consent')
            })

            it('collapses the same template resource across pages', async () => {
                await buildSite()
                const html = doc({
                    head: ['<title>T</title>', '<script src="https://cdn.example.org/a.js"></script>'],
                })
                await write('public/index.html', html)
                await write('public/about.html', html)
                const results = thirdParty()
                expect(results).toHaveLength(1)
                expect(results[0].files).toHaveLength(2)
            })
        })

        describe('privacy-consent-leak', () => {
            const head = (h) => h.message.split(' — ')[0]

            it('warns on each data-consent element that still loads, own host included', async () => {
                const hits = await check('privacy-consent-leak', doc({
                    body: [
                        '<main><h1>Hi</h1>',
                        '<script data-consent="analytics" src="https://cdn.example.org/a.js"></script>',
                        '<script type="module" data-consent="analytics" src="/js/stats.js"></script>',
                        '<script data-consent="analytics">gtag(\'js\')</script>',
                        '<iframe data-consent="media" hidden src="https://www.youtube-nocookie.com/embed/abc"></iframe>',
                        '<iframe data-consent="media" hidden srcdoc="hi" data-consent-src="https://e.example/x"></iframe>',
                        '<embed data-consent="media" hidden src="https://media.example/a.swf">',
                        '<object data-consent="media" hidden data="https://media.example/a.pdf"></object>',
                        '<video data-consent="media" hidden poster="https://media.example/p.jpg" ' +
                            'data-consent-src="https://media.example/v.mp4">',
                        '<source srcset="https://media.example/v.webm" type="video/webm">',
                        '<track kind="captions" src="https://media.example/v.vtt">',
                        '</video>',
                        '<audio data-consent="media" hidden src="/a.mp3"></audio>',
                        '</main>',
                    ],
                }))
                expect(hits.map((h) => [h.line, head(h)])).toEqual([
                    [8, '`<script data-consent="analytics" src="https://cdn.example.org/a.js">` is marked `data-consent` but runs as JavaScript'],
                    [9, '`<script data-consent="analytics" type="module" src="/js/stats.js">` is marked `data-consent` but runs as JavaScript'],
                    [10, '`<script data-consent="analytics">` is marked `data-consent` but runs as JavaScript'],
                    [11, '`<iframe src="https://www.youtube-nocookie.com/embed/abc">` is marked `data-consent` but still loads through `src`'],
                    [12, '`<iframe>` is marked `data-consent` but still loads through `srcdoc`'],
                    [13, '`<embed src="https://media.example/a.swf">` is marked `data-consent` but still loads through `src`'],
                    [14, '`<object data="https://media.example/a.pdf">` is marked `data-consent` but still loads through `data`'],
                    [15, '`<video poster="https://media.example/p.jpg">` is marked `data-consent` but still loads through `poster`'],
                    [16, '`<source srcset="https://media.example/v.webm">` is inside a `data-consent` `<video>` but still loads through `srcset`'],
                    [17, '`<track src="https://media.example/v.vtt">` is inside a `data-consent` `<video>` but still loads through `src`'],
                    [19, '`<audio src="/a.mp3">` is marked `data-consent` but still loads through `src`'],
                ])
                expect(hits[0].message).toContain(
                    'set `type="text/plain"`, rename `src` to `data-src`, as in the markup of ' +
                    '@nera-static/plugin-consent (§ 25 TDDDG)')
                expect(hits[1].message).toContain(
                    'set `type="text/plain"`, rename `src` to `data-src`, add `data-type="module"`')
                expect(hits[2].message).toContain('the browser runs it before the visitor agrees; ' +
                    'set `type="text/plain"`, as in the markup')
                expect(hits[4].message).toContain('; remove `srcdoc`, as in the markup')
            })

            it('names every live attribute of one element in one finding', async () => {
                const hits = await check('privacy-consent-leak', doc({
                    body: [
                        '<main><h1>Hi</h1>',
                        '<video data-consent="media" src="/v.mp4" poster="/p.jpg"></video>',
                        '</main>',
                    ],
                }))
                expect(hits).toHaveLength(1)
                expect(hits[0].message).toContain('`<video src="/v.mp4" poster="/p.jpg">` is marked ' +
                    '`data-consent` but still loads through `src` and `poster` — the browser ' +
                    'fetches it before the visitor agrees; rename `src` to `data-consent-src` ' +
                    'and rename `poster` to `data-consent-poster`')
            })

            it('stays silent on plugin-consent\'s own markup and on unmarked elements', async () => {
                expect(await check('privacy-consent-leak', doc({
                    head: [
                        '<title>T</title>',
                        '<script type="text/plain" data-consent="analytics" ' +
                            'data-src="https://matomo.example.com/matomo.js" async></script>',
                        '<script type="text/plain" data-consent="analytics">var _paq = []</script>',
                        '<script type="text/plain" data-consent="analytics" data-type="module" ' +
                            'data-src="/js/stats.js"></script>',
                    ],
                    body: [
                        '<main><h1>Hi</h1>',
                        '<div class="nera-consent-embed" data-consent-embed data-consent="media">' +
                            '<iframe data-consent="media" data-consent-src="https://www.youtube-nocookie.com/embed/abc" ' +
                            'title="Video" hidden></iframe>' +
                            '<div class="nera-consent-embed__placeholder"><button type="button" data-consent-load>Load</button>' +
                            '<button type="button" data-consent-open>Settings</button></div></div>',
                        '<div class="nera-consent-embed" data-consent-embed data-consent="media">',
                        '<video data-consent="media" controls data-consent-poster="https://cdn.example.com/p.jpg" hidden>',
                        '<source data-consent-src="https://cdn.example.com/v.webm" type="video/webm">',
                        '<source data-consent-srcset="https://cdn.example.com/v.mp4" type="video/mp4">',
                        '<track data-consent-src="https://cdn.example.com/c.vtt" kind="captions">',
                        '</video>',
                        '<div class="nera-consent-embed__placeholder"></div>',
                        '</div>',
                        '<embed data-consent="media" data-consent-src="https://cdn.example.com/a.swf" hidden>',
                        '<object data-consent="media" data-consent-data="https://cdn.example.com/a.pdf" hidden></object>',
                        // not marked: privacy-third-party's business, not this rule's
                        '<script src="https://cdn.example.org/a.js"></script>',
                        '<video src="https://cdn.example.org/v.mp4"><source src="https://cdn.example.org/v.webm"></video>',
                        '<picture><source srcset="https://cdn.example.org/a.avif"><img src="/a.png" alt=""></picture>',
                        '</main>',
                    ],
                }))).toEqual([])
            })

            it('is turned off in config/validate.yaml', async () => {
                const html = doc({
                    body: ['<main><h1>Hi</h1>', '<iframe data-consent="media" src="/x.html"></iframe>', '</main>'],
                })
                expect(await check('privacy-consent-leak', html)).toHaveLength(1)
                expect(await check('privacy-consent-leak', html, {
                    config: 'rules:\n  privacy-consent-leak: off\n',
                })).toEqual([])
            })

            it('gives exactly the expected findings on gated, ungated and mis-gated markup', async () => {
                await buildSite()
                await write('public/index.html', doc({
                    head: [
                        '<title>T</title>',
                        // gated
                        '<script type="text/plain" data-consent="analytics" ' +
                            'data-src="https://www.googletagmanager.com/gtag/js?id=G-1"></script>',
                        // ungated
                        '<script src="https://cdn.example.org/a.js"></script>',
                    ],
                    body: [
                        '<a href="#main">Skip</a>',
                        '<main id="main"><h1>Hi</h1>',
                        // gated
                        '<div class="nera-consent-embed" data-consent-embed data-consent="media">' +
                            '<iframe data-consent="media" data-consent-src="https://www.youtube-nocookie.com/embed/abc" ' +
                            'title="Video" hidden></iframe></div>',
                        // ungated
                        '<iframe src="https://player.vimeo.com/video/1" title="Vimeo"></iframe>',
                        // mis-gated: still loads, so both rules report it (D2)
                        '<iframe data-consent="maps" hidden src="https://maps.google.com/maps?q=x" title="Map"></iframe>',
                        '</main>',
                    ],
                }))
                expect(validateOutput({ cwd }).map((r) => [r.rule, r.line, r.message.split(' — ')[0]])).toEqual([
                    ['privacy-third-party', 6, 'loads cdn.example.org'],
                    ['privacy-third-party', 12, 'loads a Vimeo embed from player.vimeo.com'],
                    ['privacy-third-party', 13, 'loads a map from maps.google.com'],
                    ['privacy-consent-leak', 13,
                        '`<iframe src="https://maps.google.com/maps?q=x">` is marked `data-consent` but still loads through `src`'],
                ])
            })
        })

        describe('privacy-insecure', () => {
            it('warns on http:// resources and form actions, by element', async () => {
                const hits = await check('privacy-insecure', doc({
                    body: [
                        '<main><h1>Hi</h1>',
                        '<img src="http://example.com/a.png" alt="">',
                        '<form action="http://example.com/send"><button>Send</button></form>',
                        '</main>',
                    ],
                }))
                expect(hits.map((h) => h.line)).toEqual([8, 9])
                expect(hits[0].message).toContain('`<img src="http://example.com/a.png">` loads over plain http')
                expect(hits[1].message).toContain('`<form action="http://example.com/send">` sends its data over plain http')
                expect(hits[1].message).toContain('Art. 32 DSGVO')
            })

            it('covers <embed>, <object> and <track>, but not scripts that never run', async () => {
                const hits = await check('privacy-insecure', doc({
                    head: [
                        '<title>T</title>',
                        '<script type="text/plain" src="http://example.com/inert.js"></script>',
                    ],
                    body: [
                        '<main><h1>Hi</h1>',
                        '<embed src="http://example.com/a.swf">',
                        '<object data="http://example.com/a.pdf"></object>',
                        '<video src="/v.mp4"><track src="http://example.com/v.vtt"></video>',
                        '</main>',
                    ],
                }))
                expect(hits.map((h) => h.message.split(' loads ')[0])).toEqual([
                    '`<embed src="http://example.com/a.swf">`',
                    '`<object data="http://example.com/a.pdf">`',
                    '`<track src="http://example.com/v.vtt">`',
                ])
            })

            it('stays silent on https, relative URLs and plain http links', async () => {
                expect(await check('privacy-insecure', doc({
                    body: [
                        '<main><h1>Hi</h1>',
                        '<img src="https://example.com/a.png" alt="">',
                        '<img src="/a.png" alt="">',
                        '<a href="http://example.com/">Old site</a>',
                        '<form action="/send"><button>Send</button></form>',
                        '</main>',
                    ],
                }))).toEqual([])
            })
        })

        describe('privacy-storage (opt-in)', () => {
            const enabled = 'rules:\n  privacy-storage: warning\n'

            it('is off until enabled', async () => {
                expect(await check('privacy-storage', doc({
                    body: ['<main><h1>Hi</h1></main>', '<script>localStorage.setItem("a", 1)</script>'],
                }))).toEqual([])
            })

            it('warns on an inline script touching device storage, at the line', async () => {
                const [hit, ...rest] = await check('privacy-storage', doc({
                    body: [
                        '<main><h1>Hi</h1></main>',
                        '<script>',
                        'const theme = "dark"',
                        'localStorage.setItem("theme", theme); document.cookie = "a=1"',
                        '</script>',
                    ],
                }), { config: enabled })
                expect(rest).toEqual([])
                expect(hit.line).toBe(10)
                expect(hit.message).toContain('inline `<script>` uses `document.cookie`, `localStorage`')
                expect(hit.message).toContain('§ 25 TDDDG')
            })

            it('ignores scripts without storage, external scripts and JSON-LD', async () => {
                expect(await check('privacy-storage', doc({
                    body: [
                        '<main><h1>Hi</h1></main>',
                        '<script>console.log("hi")</script>',
                        '<script src="/js/app.js"></script>',
                        '<script type="application/ld+json">{"localStorage": 1}</script>',
                    ],
                }), { config: enabled })).toEqual([])
            })

            it('reads .js files in the output, without source', async () => {
                await buildSite()
                await write('config/validate.yaml', enabled)
                await write('public/js/app.js', 'const a = 1\nsessionStorage.clear()\n')
                await write('public/js/plain.js', 'console.log("no storage")\n')
                const results = validateOutput({ cwd })
                expect(results).toEqual([
                    expect.objectContaining({
                        file: 'public/js/app.js',
                        line: 2,
                        rule: 'privacy-storage',
                    }),
                ])
                expect(results[0]).not.toHaveProperty('source')
                expect(results[0].message).toContain('script uses `sessionStorage`')
            })
        })

        describe('legal-imprint-link and legal-privacy-link', () => {
            const bare = (lang, body) =>
                doc({ body: ['<main><h1>Hi</h1></main>', ...body], footer: false })
                    .replace('lang="en"', `lang="${lang}"`)

            it('warn on a page without links to the legal pages, at <body>', async () => {
                await buildSite()
                await write('public/index.html', bare('en', []))
                const results = validateOutput({ cwd }).filter((r) => r.rule.startsWith('legal-'))
                expect(results.map((r) => [r.rule, r.line])).toEqual([
                    ['legal-imprint-link', 6],
                    ['legal-privacy-link', 6],
                ])
                expect(results[0].message).toContain('(Impressum, Imprint, Legal notice)')
                expect(results[0].message).toContain('§ 5 DDG')
                expect(results[1].message).toContain('Art. 13 DSGVO')
            })

            it('accept German and English link text, in any case, and aria-label', async () => {
                await buildSite()
                await write('public/index.html', bare('de', [
                    '<a href="/impressum.html">IMPRESSUM</a>',
                    '<a href="/datenschutz.html" aria-label="Datenschutzerklärung">§</a>',
                ]))
                await write('public/en.html', bare('en-GB', [
                    '<a href="/imprint.html">Legal notice</a>',
                    '<a href="/privacy.html">Data protection</a>',
                ]))
                expect(validateOutput({ cwd }).filter((r) => r.rule.startsWith('legal-'))).toEqual([])
            })

            it('do not guess for a language without words and without config', async () => {
                expect(await check('legal-imprint-link', bare('es', [
                    '<a href="/es/aviso-legal.html">Aviso legal</a>',
                ]))).toEqual([])
            })

            it('use legal.<kind> for the page\'s language, comparing paths not text', async () => {
                const config = [
                    'legal:',
                    '  imprint:',
                    '    es: /es/aviso-legal.html',
                    '    de: /de/impressum.html',
                    '',
                ].join('\n')
                await buildSite()
                await write('config/app.yaml', 'name: Test\norigin: https://example.com\n')
                await write('config/validate.yaml', config)
                await write('public/es/index.html', bare('es', ['<a href="aviso-legal">Aviso legal</a>']))
                await write('public/es/a.html', bare('es', ['<a href="https://example.com/es/aviso-legal.html">x</a>']))
                await write('public/de/index.html', bare('de', ['<a href="/de/kontakt.html">Impressum</a>']))
                const hits = validateOutput({ cwd }).filter((r) => r.rule === 'legal-imprint-link')

                expect(hits).toEqual([
                    expect.objectContaining({ file: 'public/de/index.html', line: 6 }),
                ])
                expect(hits[0].message).toContain('no link to the imprint (`/de/impressum.html`)')
            })
        })

        describe('legal-outdated-law', () => {
            // A site whose pages all link to /imprint.html and /privacy.html in
            // the footer; `pages` maps output paths to extra body lines.
            async function site(pages, config) {
                await buildSite()
                if (config) await write('config/validate.yaml', config)
                for (const [file, body] of Object.entries(pages)) {
                    await write(`public/${file}`, doc({ body: ['<main><h1>Hi</h1>', ...body, '</main>'] }))
                }
                return validateOutput({ cwd }).filter((r) => r.rule === 'legal-outdated-law')
            }

            it('warns on the legal pages the heuristic finds, once per law, at the line', async () => {
                const hits = await site({
                    'imprint.html': ['<p>Angaben gemäß § 5 TMG</p>', '<p>Telemediengesetz</p>', '<p>§ 55 Abs. 2 RStV</p>'],
                    'privacy.html': ['<p>Cookies: § 25 TTDSG.</p>'],
                })
                expect(hits.map((h) => [h.file, h.line, h.message.split(' — ')[0]])).toEqual([
                    ['public/imprint.html', 8, 'legal page cites the TMG (Telemediengesetz)'],
                    ['public/imprint.html', 10, 'legal page cites § 55 RStV'],
                    ['public/privacy.html', 8, 'legal page cites the TTDSG'],
                ])
                expect(hits[0].message).toContain('§ 5 DDG')
            })

            it('ignores other pages, a stray "Datenschutz" link and script text', async () => {
                const hits = await site({
                    'imprint.html': ['<p>Angaben gemäß § 5 DDG</p>', '<script>// TMG</script>'],
                    'blog/cookies.html': ['<p>Das TTDSG heißt jetzt TDDDG.</p>'],
                    'blog/index.html': ['<a href="/blog/cookies.html">Datenschutz bei Cookie-Bannern</a>'],
                })
                expect(hits).toEqual([])
            })

            it('checks the configured pages instead of the heuristic\'s', async () => {
                const hits = await site({
                    'privacy.html': ['<p>TTDSG</p>'],
                    'rechtliches/datenschutz.html': ['<p>§ 25 TTDSG</p>'],
                }, 'legal:\n  privacy:\n    en: /rechtliches/datenschutz.html\n')
                expect(hits).toEqual([
                    expect.objectContaining({ file: 'public/rechtliches/datenschutz.html', line: 8 }),
                ])
            })
        })

        describe('config/validate.yaml values', () => {
            it('reports unusable legal and privacy values and runs on', async () => {
                await buildSite()
                await write('config/validate.yaml', [
                    'legal:',
                    '  imprint: [/impressum.html]',
                    '  privacy:',
                    '    de: datenschutz.html',
                    'privacy:',
                    '  allowed_hosts:',
                    '    - https://cdn.example.org',
                    '    - cdn.example.net',
                    '',
                ].join('\n'))
                await write('public/index.html', doc({
                    head: [
                        '<title>T</title>',
                        '<script src="https://cdn.example.org/a.js"></script>',
                        '<script src="https://cdn.example.net/a.js"></script>',
                    ],
                }))
                const results = validateOutput({ cwd })
                const config = results.filter((r) => r.rule === 'config-invalid')
                expect(config.map((r) => r.message.split(' — ')[0])).toEqual([
                    'legal.imprint must map languages to paths',
                    'legal.privacy.de is "datenschutz.html"',
                    'privacy.allowed_hosts has "https://cdn.example.org"',
                ])
                expect(config.every((r) => r.severity === 'warning')).toBe(true)
                expect(results.filter((r) => r.rule === 'privacy-third-party')
                    .map((r) => r.message.split(' — ')[0])).toEqual(['loads cdn.example.org'])
            })

            it('reports a legal or privacy key that is not a mapping', async () => {
                await buildSite()
                await write('config/validate.yaml', 'legal: yes\nprivacy: [a]\n')
                const results = validateOutput({ cwd })
                expect(results.map((r) => r.rule)).toEqual(['config-invalid', 'config-invalid'])
            })
        })

        describe('seo-jsonld', () => {
            const ld = (text) => `<script type="application/ld+json">${text}</script>`

            it('warns on a block that is not valid JSON, at the line of the error', async () => {
                const hits = await check('seo-jsonld', doc({
                    body: [
                        '<main><h1>Hi</h1></main>',
                        '<script type="application/ld+json">',
                        '{',
                        '  "@context": "https://schema.org",',
                        '  "name": "x",',
                        '}',
                        '</script>',
                    ],
                }))
                expect(hits).toHaveLength(1)
                expect(hits[0]).toMatchObject({
                    file: 'public/index.html',
                    line: 12,
                    severity: 'warning',
                    source: 'pages/index.md',
                })
                expect(hits[0].message).toContain(
                    'is not valid JSON (Expected double-quoted property name in JSON at position 54)')
                expect(hits[0].message).not.toContain('column')
                expect(hits[0].message).toContain('search engines ignore the whole block')
            })

            it('counts from the text when the tag wraps, and from the tag without a position', async () => {
                const hits = await check('seo-jsonld', doc({
                    body: [
                        '<main><h1>Hi</h1></main>',
                        '<script',
                        '  type="application/ld+json">{"a": 1,',
                        '"b": 2} x</script>',
                        '<script type="application/ld+json">{',
                        '"a": tru',
                        '}</script>',
                    ],
                }))
                expect(hits.map((h) => h.line)).toEqual([10, 11])
                expect(hits[0].message).toContain('Unexpected non-whitespace character after JSON')
                expect(hits[1].message).toContain('Unexpected token')
                for (const h of hits) expect(h.message).not.toContain('\n')
            })

            it('warns on an empty block', async () => {
                const hits = await check('seo-jsonld', doc({
                    body: ['<main><h1>Hi</h1></main>', ld(''), ld('\n  \n')],
                }))
                expect(hits.map((h) => [h.line, h.message.split(' — ')[0]])).toEqual([
                    [8, '`<script type="application/ld+json">` is empty'],
                    [9, '`<script type="application/ld+json">` is empty'],
                ])
            })

            it('warns on a parsed block without @context: object, array item, non-object', async () => {
                const hits = await check('seo-jsonld', doc({
                    body: [
                        '<main><h1>Hi</h1></main>',
                        ld('{"@type": "WebPage", "name": "x"}'),
                        ld('[{"@context": "https://schema.org", "@type": "A"}, {"@type": "B"}, "c"]'),
                        ld('"just a string"'),
                        ld('null'),
                        ld('{"@context": "", "@type": "A"}'),
                    ],
                }))
                // Identical messages on one page are grouped, so sort by line.
                hits.sort((a, b) => a.line - b.line)
                expect(hits.map((h) => [h.line, h.message.split(' — ')[0]])).toEqual([
                    [8, '`<script type="application/ld+json">` has no `@context`'],
                    [9, '`<script type="application/ld+json">` array items 2, 3 (counting from 1) have no `@context`'],
                    [10, '`<script type="application/ld+json">` holds a JSON string, not a JSON-LD object'],
                    [11, '`<script type="application/ld+json">` holds null, not a JSON-LD object'],
                    [12, '`<script type="application/ld+json">` has no `@context`'],
                ])
                expect(hits[0].message).toContain('add `"@context": "https://schema.org"`')
            })

            it('accepts valid blocks: escaped plugin output, @graph, arrays, any type casing', async () => {
                expect(await check('seo-jsonld', doc({
                    head: [
                        '<title>T</title>',
                        // plugin-structured-data escapes <, > and & as \uXXXX
                        ld('{"@context":"https://schema.org","@type":"WebPage",' +
                            '"name":"a \\u003c/script\\u003e \\u0026 b"}'),
                        ld('{"@context": "https://schema.org", "@graph": [' +
                            '{"@type": "WebSite", "name": "S"}, {"@type": "Person", "name": "P"}]}'),
                    ],
                    body: [
                        '<main><h1>Hi</h1></main>',
                        ld('[{"@context": "https://schema.org", "@type": "A"}, ' +
                            '{"@context": {"@vocab": "https://schema.org/"}, "@type": "B"}]'),
                        '<script type=" Application/LD+JSON ">{"@context": "https://schema.org"}</script>',
                    ],
                }))).toEqual([])
            })

            it('never reads JavaScript or other script types as JSON-LD', async () => {
                expect(await check('seo-jsonld', doc({
                    body: [
                        '<main><h1>Hi</h1></main>',
                        '<script>{ not json</script>',
                        '<script type="module">import x from "/x.js"</script>',
                        '<script type="application/json">{</script>',
                        '<script type="application/ld+json; charset=utf-8">{</script>',
                    ],
                }))).toEqual([])
            })
        })
    })

    describe('source mapping', () => {
        it('maps a nested output file to its page', async () => {
            await buildSite()
            await write('pages/de/impressum.md', '---\nlayout: x\n---\n')
            await write('public/de/impressum.html', page(''))
            const [finding] = validateOutput({ cwd })
            expect(finding.source).toBe('pages/de/impressum.md')
        })

        it('omits source for output with no page behind it', async () => {
            await buildSite()
            await write('public/tags/nera.html', page(''))
            const [finding] = validateOutput({ cwd })
            expect(finding.file).toBe('public/tags/nera.html')
            expect(finding).not.toHaveProperty('source')
        })
    })

    describe('collapsing', () => {
        it('reports one finding repeated on two files once', async () => {
            await buildSite()
            await write('public/index.html', page(''))
            await write('public/about.html', page(''))
            const results = validateOutput({ cwd })

            expect(results).toHaveLength(1)
            const [finding] = results
            expect(finding.file).toBe('public/about.html')
            expect(finding.message).toContain(
                'on 2 pages, e.g. public/about.html, public/index.html)',
            )
            expect(finding.files).toEqual([
                { file: 'public/about.html', line: 2 },
                { file: 'public/index.html', line: 2, source: 'pages/index.md' },
            ])
        })

        it('names only the first three files and counts them all', async () => {
            await buildSite()
            for (const name of ['a', 'b', 'c', 'd']) {
                await write(`public/${name}.html`, page(''))
            }
            const [finding] = validateOutput({ cwd })
            expect(finding.message).toContain(
                'on 4 pages, e.g. public/a.html, public/b.html, public/c.html, …)',
            )
            expect(finding.files).toHaveLength(4)
        })

        it('keeps a finding on a single file as it is', async () => {
            await buildSite()
            await write('public/index.html', page(''))
            const [finding] = validateOutput({ cwd })
            expect(finding).not.toHaveProperty('files')
            expect(finding.message).not.toContain('pages, e.g.')
        })
    })

    describe('config/validate.yaml', () => {
        it('promotes a rule to error', async () => {
            await buildSite()
            await write('public/index.html', page(''))
            await write('config/validate.yaml', 'rules:\n  a11y-html-lang: error\n')
            const results = validateOutput({ cwd })
            expect(results[0].severity).toBe('error')
            expect(hasErrors(results)).toBe(true)
        })

        it('turns a rule off', async () => {
            await buildSite()
            await write('public/index.html', page(''))
            await write('config/validate.yaml', 'rules:\n  a11y-html-lang: off\n')
            expect(validateOutput({ cwd })).toEqual([])
        })

        it('ignores rules it does not know', async () => {
            await buildSite()
            await write('config/validate.yaml', 'rules:\n  a11y-from-the-future: error\n')
            expect(validateOutput({ cwd })).toEqual([])
        })

        it('warns on an unknown level and keeps the default', async () => {
            await buildSite()
            await write('public/index.html', page(''))
            await write('config/validate.yaml', 'rules:\n  a11y-html-lang: eror\n')
            const results = validateOutput({ cwd })

            const config = results.find((r) => r.rule === 'config-invalid')
            expect(config).toEqual(
                expect.objectContaining({
                    file: 'config/validate.yaml',
                    severity: 'warning',
                }),
            )
            const lang = results.find((r) => r.rule === 'a11y-html-lang')
            expect(lang.severity).toBe('warning')
        })

        it('reports a config that does not parse, then runs on defaults', async () => {
            await buildSite()
            await write('public/index.html', page(''))
            await write('config/validate.yaml', 'rules: [unterminated\n')
            const results = validateOutput({ cwd })

            expect(results.find((r) => r.rule === 'yaml-parse')).toEqual(
                expect.objectContaining({
                    file: 'config/validate.yaml',
                    severity: 'error',
                }),
            )
            expect(results.find((r) => r.rule === 'a11y-html-lang')).toBeDefined()
        })
    })

    describe('validate_ignore', () => {
        it('silences a rule for the page that lists it', async () => {
            await buildSite()
            await write(
                'pages/index.md',
                '---\nlayout: x\nvalidate_ignore: [a11y-html-lang]\n---\n',
            )
            await write('public/index.html', page(''))
            expect(validateOutput({ cwd })).toEqual([])
        })

        it('accepts a single id instead of a list', async () => {
            await buildSite()
            await write(
                'pages/index.md',
                '---\nlayout: x\nvalidate_ignore: a11y-html-lang\n---\n',
            )
            await write('public/index.html', page(''))
            expect(validateOutput({ cwd })).toEqual([])
        })

        it('leaves other pages alone', async () => {
            await buildSite()
            await write(
                'pages/index.md',
                '---\nlayout: x\nvalidate_ignore: [a11y-html-lang]\n---\n',
            )
            await write('pages/about.md', '---\nlayout: x\n---\n')
            await write('public/index.html', page(''))
            await write('public/about.html', page(''))
            const results = validateOutput({ cwd })
            expect(results).toHaveLength(1)
            expect(results[0].file).toBe('public/about.html')
        })

        // The frontmatter is split and parsed as core reads it.
        it.each([
            ['CRLF line endings', '---\r\nlayout: x\r\nvalidate_ignore: [a11y-html-lang]\r\n---\r\n'],
            ['a repeated key, the last one winning', '---\nvalidate_ignore: []\nvalidate_ignore: [a11y-html-lang]\n---\n'],
            ['a << merge key', '---\nbase: &b\n  validate_ignore: [a11y-html-lang]\n<<: *b\n---\n'],
            ['a fence that is never closed', '---\nlayout: x\nvalidate_ignore: [a11y-html-lang]\n'],
        ])('reads validate_ignore from %s', async (_, frontmatter) => {
            await buildSite()
            await write('pages/index.md', frontmatter)
            await write('public/index.html', page(''))
            expect(validateOutput({ cwd })).toEqual([])
        })

        it('does not end the frontmatter at a ---- line', async () => {
            await buildSite()
            // Core reads no block it can parse here, so it ignores nothing.
            await write(
                'pages/index.md',
                '---\nvalidate_ignore: [a11y-html-lang]\n----\n',
            )
            await write('public/index.html', page(''))
            expect(validateOutput({ cwd }).map((r) => r.rule)).toEqual(['a11y-html-lang'])
        })
    })

    describe('ignore', () => {
        it('drops findings on listed paths before collapsing', async () => {
            await buildSite()
            await write('public/index.html', page(''))
            await write('public/tags/a.html', page(''))
            await write('public/tags/b.html', page(''))
            await write(
                'config/validate.yaml',
                'ignore:\n  a11y-html-lang: [public/tags]\n',
            )
            const results = validateOutput({ cwd })
            expect(results).toHaveLength(1)
            expect(results[0].file).toBe('public/index.html')
            expect(results[0].message).not.toContain('on ')
        })

        it('leaves other rules on the same path alone', async () => {
            await buildSite()
            await write('public/tags/a.html', page(''))
            await write(
                'config/validate.yaml',
                'ignore:\n  a11y-title: [public/tags]\n',
            )
            const results = validateOutput({ cwd })
            expect(results.map((r) => r.rule)).toEqual(['a11y-html-lang'])
        })

        it('silences seo-jsonld on a listed path', async () => {
            await buildSite()
            const broken = page().replace('<title>',
                '<script type="application/ld+json">{</script><title>')
            await write('public/index.html', broken)
            await write('public/x/a.html', broken)
            await write('config/validate.yaml', 'ignore:\n  seo-jsonld: [public/x]\n')
            const results = validateOutput({ cwd })
            expect(results.map((r) => [r.rule, r.file])).toEqual([
                ['seo-jsonld', 'public/index.html'],
            ])
        })
    })

    it('formats through the shared formatter', async () => {
        await buildSite()
        await write('public/index.html', page(''))
        const out = formatResults(validateOutput({ cwd }))
        expect(out).toContain('public/index.html')
        expect(out).toContain('a11y-html-lang')
        expect(out).toContain('0 error(s), 1 warning(s)')
    })

    it('ends the output report with the not-proof-of-compliance note', async () => {
        await buildSite()
        const out = formatOutputResults(validateOutput({ cwd }))
        expect(out).toContain('No problems found.')
        expect(out.trimEnd().endsWith(OUTPUT_NOTE)).toBe(true)
    })

    describe('messages say what to do', () => {
        // A body that is clean for the page rules, so each case adds one problem.
        const clean = '<a href="#main">Skip</a>'
        const optIn = (...ids) =>
            `rules:\n${ids.map((id) => `  ${id}: warning`).join('\n')}\n`
        const legalPage = doc({
            body: [clean, '<main id="main"><h1>I</h1>', '<p>§ 5 TMG</p>',
                '<p>TTDSG</p>', '<p>§ 55 RStV</p>', '</main>'],
        })

        // [name, rule, files over buildSite (public/index.html unless named),
        //  phrase the fix must contain]
        const CASES = [
            ['a11y-html-lang without <html>', 'a11y-html-lang',
                { 'public/index.html': '<p>x</p>' }, 'wrap the layout in `<html lang="…">`'],
            ['a11y-html-lang without lang', 'a11y-html-lang',
                { 'public/index.html': page('') }, 'set it in the layout, such as `<html lang="de">`'],
            ['a11y-title', 'a11y-title',
                { 'public/index.html': doc({ head: [], body: [clean, '<main id="main"><h1>a</h1></main>'] }) },
                'give the layout\'s `<head>` a `<title>`'],
            ['a11y-h1, none', 'a11y-h1',
                { 'public/index.html': doc({ body: [clean, '<main id="main"></main>'] }) },
                'mark the main heading as `<h1>`'],
            ['a11y-h1, two', 'a11y-h1',
                { 'public/index.html': doc({ body: [clean, '<main id="main"><h1>a</h1><h1>b</h1></main>'] }) },
                'keep one and make the others `<h2>`'],
            ['a11y-heading-skip', 'a11y-heading-skip',
                { 'public/index.html': doc({ body: [clean, '<main id="main"><h1>a</h1><h3>b</h3></main>'] }) },
                'use `<h2>` here, or add the missing level'],
            ['a11y-link-name', 'a11y-link-name',
                { 'public/index.html': doc({ body: [clean, '<main id="main"><h1>a</h1><a href="/x"></a></main>'] }) },
                'give it visible text or an `aria-label`'],
            ['a11y-main, none', 'a11y-main',
                { 'public/index.html': doc({ body: [clean, '<div id="main"><h1>a</h1></div>'] }) },
                'wrap the page content in one `<main>` in the layout'],
            ['a11y-main, two', 'a11y-main',
                { 'public/index.html': doc({ body: [clean, '<main id="main"><h1>a</h1></main><main></main>'] }) },
                'make the others `<section>` or `<div>`'],
            ['a11y-skip-link, missing', 'a11y-skip-link',
                { 'public/index.html': doc({ body: ['<main id="main"><h1>a</h1></main>'] }) },
                'start the layout\'s `<body>` with a link such as `<a href="#main">Skip to content</a>`'],
            ['a11y-skip-link, to nowhere', 'a11y-skip-link',
                { 'public/index.html': doc({ body: ['<a href="#nope">Skip</a><main><h1>a</h1></main>'] }) },
                'add `id="nope"` to the main content, or fix the link'],
            ['a11y-nav-name', 'a11y-nav-name',
                { 'public/index.html': doc({ body: [clean, '<nav></nav><nav></nav><main id="main"><h1>a</h1></main>'] }) },
                'give it one, such as `aria-label="Main"`'],
            ['a11y-duplicate-id', 'a11y-duplicate-id',
                { 'public/index.html': doc({ body: [clean, '<main id="main"><h1 id="main">a</h1></main>'] }) },
                'make each `id` unique'],
            ['a11y-viewport-zoom', 'a11y-viewport-zoom',
                { 'public/index.html': page().replace('<title>', '<meta name="viewport" content="width=device-width, user-scalable=no"><title>') },
                'remove `user-scalable=no` from its `content`'],
            ['a11y-link-lang', 'a11y-link-lang', {
                'config/validate.yaml': optIn('a11y-link-lang'),
                'public/index.html': doc({ body: [clean, '<main id="main"><h1>a</h1><a href="/de/" hreflang="de">Deutsch</a></main>'] }),
            }, 'add `lang="de"` to the link'],
            ['a11y-reduced-motion', 'a11y-reduced-motion', {
                'config/validate.yaml': optIn('a11y-reduced-motion'),
                'public/site.css': 'html { scroll-behavior: smooth }\n',
            }, 'turn the motion off inside `@media (prefers-reduced-motion: reduce)`'],
            ['privacy-third-party, Google Fonts', 'privacy-third-party',
                { 'public/index.html': page().replace('<title>', '<link rel="stylesheet" href="https://fonts.googleapis.com/css2"><title>') },
                'consider self-hosting the fonts (cf. LG München I, 3 O 17493/20), or list the host under `privacy.allowed_hosts` in config/validate.yaml'],
            ['privacy-third-party, Tag Manager', 'privacy-third-party',
                { 'public/index.html': page().replace('<title>', '<script src="https://www.googletagmanager.com/gtag/js"></script><title>') },
                'load it only after the visitor agrees, e.g. gate the element with `data-consent` (the markup of @nera-static/plugin-consent), or list the host under `privacy.allowed_hosts`'],
            ['privacy-third-party, another host, gateable', 'privacy-third-party',
                { 'public/index.html': page().replace('<title>', '<script src="https://cdn.example.org/a.js"></script><title>') },
                'self-host the resource, gate the element with `data-consent` (the markup of @nera-static/plugin-consent) so it loads only after the visitor agrees, or name the host in the privacy policy and list the host under `privacy.allowed_hosts`'],
            ['privacy-third-party, another host, not gateable', 'privacy-third-party',
                { 'public/index.html': page().replace('<title>', '<link rel="icon" href="https://cdn.example.org/f.svg"><title>') },
                'self-host the resource, or name the host in the privacy policy and list the host under `privacy.allowed_hosts`'],
            ['privacy-consent-leak, script', 'privacy-consent-leak',
                { 'public/index.html': page().replace('<title>', '<script data-consent="analytics" src="/js/a.js"></script><title>') },
                'set `type="text/plain"`, rename `src` to `data-src`, as in the markup of @nera-static/plugin-consent'],
            ['privacy-consent-leak, iframe', 'privacy-consent-leak',
                { 'public/index.html': page().replace('<title>', '<iframe data-consent="media" hidden src="/x.html"></iframe><title>') },
                'rename `src` to `data-consent-src`, as in the markup of @nera-static/plugin-consent'],
            ['privacy-storage', 'privacy-storage', {
                'config/validate.yaml': optIn('privacy-storage'),
                'public/index.html': page().replace('<title>', '<script>localStorage.x = 1</script><title>'),
            }, 'confirm that it is, or ask for consent before the script runs'],
            ['legal-imprint-link, by link text', 'legal-imprint-link',
                { 'public/index.html': doc({ body: [clean, '<main id="main"><h1>a</h1></main>'], footer: false }) },
                'link it from the layout, such as in the footer, or, if it is linked under another name, set `legal.imprint`'],
            ['legal-privacy-link, configured', 'legal-privacy-link', {
                'config/validate.yaml': 'legal:\n  privacy:\n    en: /data.html\n',
                'public/index.html': page(),
            }, 'link it from the layout, such as in the footer (Art. 13 DSGVO)'],
            ['legal-outdated-law, TMG', 'legal-outdated-law',
                { 'public/imprint.html': legalPage }, 'cite § 5 DDG for the imprint duty instead'],
            ['legal-outdated-law, TTDSG', 'legal-outdated-law',
                { 'public/imprint.html': legalPage }, 'cite the TDDDG instead'],
            ['legal-outdated-law, RStV', 'legal-outdated-law',
                { 'public/imprint.html': legalPage }, 'cite § 18 MStV instead'],
            ['seo-jsonld, not valid JSON', 'seo-jsonld',
                { 'public/index.html': page().replace('<title>', '<script type="application/ld+json">{"a": 1,}</script><title>') },
                'fix the JSON at this line in the layout, or in the page\'s `structured_data` frontmatter'],
            ['seo-jsonld, no @context', 'seo-jsonld',
                { 'public/index.html': page().replace('<title>', '<script type="application/ld+json">{"@type": "WebPage"}</script><title>') },
                'add `"@context": "https://schema.org"` in the layout, or in the page\'s `structured_data` frontmatter'],
            ['config-invalid, legal not a mapping', 'config-invalid',
                { 'config/validate.yaml': 'legal: yes\n' },
                'put `imprint:` and `privacy:` under it'],
            ['config-invalid, privacy not a mapping', 'config-invalid',
                { 'config/validate.yaml': 'privacy: [a]\n' },
                'put `allowed_hosts:` under it'],
            ['config-invalid, allowed_hosts not a list', 'config-invalid',
                { 'config/validate.yaml': 'privacy:\n  allowed_hosts: cdn.example.org\n' },
                'write it as `allowed_hosts: [cdn.example.org]`'],
            ['config-invalid, legal.privacy not a mapping', 'config-invalid',
                { 'config/validate.yaml': 'legal:\n  privacy: [/x.html]\n' },
                'write it as `privacy: { de: /de/datenschutz.html }`'],
            ['config-invalid, legal.privacy.<lang> not a site path', 'config-invalid',
                { 'config/validate.yaml': 'legal:\n  privacy:\n    de: x.html\n' },
                'such as /de/datenschutz.html'],
        ]

        it.each(CASES)('%s', async (_, rule, files, phrase) => {
            await buildSite()
            for (const [rel, content] of Object.entries(files)) {
                await write(rel, content)
            }
            const messages = validateOutput({ cwd })
                .filter((r) => r.rule === rule)
                .map((r) => r.message)
            expect(messages.some((m) => m.includes(phrase))).toBe(true)
            for (const m of messages) expect(m).not.toContain('\n')
        })
    })
})

// The bin, run as a process: `--output` is the output pass, without it the
// sources are checked as before.
describe('nera-validate --output', () => {
    const bin = fileURLToPath(new URL('../bin/nera-validate.js', import.meta.url))
    const runBin = (...args) =>
        spawnSync(process.execPath, [bin, ...args], {
            cwd,
            encoding: 'utf-8',
            env: { ...process.env, NO_COLOR: '1' },
        })

    it('checks public/ and exits 0 on warnings alone', async () => {
        await buildSite()
        await write('public/index.html', page(''))
        const { status, stdout } = runBin('--output')
        expect(status).toBe(0)
        expect(stdout).toContain('a11y-html-lang')
        expect(stdout).toContain('0 error(s), 1 warning(s)')
        expect(stdout).toContain(OUTPUT_NOTE)
    })

    it('exits 1 when a rule promoted to error fires', async () => {
        await buildSite()
        await write('public/index.html', page(''))
        await write('config/validate.yaml', 'rules:\n  a11y-html-lang: error\n')
        const { status, stdout } = runBin('--output')
        expect(status).toBe(1)
        expect(stdout).toContain('1 error(s), 0 warning(s)')
    })

    it('says to build first when public/ is missing', async () => {
        await write('config/app.yaml', 'name: Test\nlang: en\n')
        const { status, stderr } = runBin('--output')
        expect(status).toBe(1)
        expect(stderr).toContain('run `nera build` first')
    })

    it('checks the sources without the flag', async () => {
        await buildSite()
        await write('public/index.html', page(''))
        const { stdout } = runBin()
        expect(stdout).not.toContain('a11y-html-lang')
        expect(stdout).not.toContain(OUTPUT_NOTE)
    })
})
